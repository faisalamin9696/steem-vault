import React, { useEffect, useRef, useState } from "react";
import {
  Zap,
  TrendingDown,
  Users,
  Navigation,
  AlertTriangle,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { Client } from "../lib/steemClient";
import { AccountData, BroadcastFn, WithdrawRoute } from "../types";
import {
  fetchOutgoingDelegations,
  fetchWithdrawRoutes,
  steemOps,
  steemToVests,
  VESTS_FALLBACK_RATIO,
  vestsToSteem,
} from "../lib/steem";
import {
  assertAccountName,
  formatAssetAmount,
  parseChainAmount,
} from "../lib/validation";
import { NumberFormat } from "../utils/preferences";
import { assetSymbol } from "../lib/network";
import { formatNumber } from "../utils/format";
import { PrivateAmount } from "../components/PrivateAmount";

interface PowerManagementProps {
  accountData: AccountData | null;
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  vestingRatio: number | null;
  numberFormat: NumberFormat;
}

type AmountUnit = "SP" | "VESTS";

export const PowerManagement: React.FC<PowerManagementProps> = ({
  accountData,
  onBroadcast,
  client,
  accountName,
  vestingRatio,
  numberFormat,
}) => {
  const [subTab, setSubTab] = useState<"up" | "down" | "delegate" | "routes">("up");

  const [powerupAmount, setPowerupAmount] = useState("");
  const [isPowerUpLoading, setIsPowerUpLoading] = useState(false);

  const [powerdownAmount, setPowerdownAmount] = useState("");
  const [powerdownUnit, setPowerdownUnit] = useState<AmountUnit>("SP");
  const [isPowerDownLoading, setIsPowerDownLoading] = useState(false);

  const [delegateTo, setDelegateTo] = useState("");
  const [delegateAmount, setDelegateAmount] = useState("");
  const [delegateUnit, setDelegateUnit] = useState<AmountUnit>("SP");
  const [isDelegateLoading, setIsDelegateLoading] = useState(false);
  const [editingDelegatee, setEditingDelegatee] = useState<string | null>(null);
  const delegateAmountRef = useRef<HTMLInputElement>(null);

  const [routeTo, setRouteTo] = useState("");
  const [routePercent, setRoutePercent] = useState("100");
  const [routeAuto, setRouteAuto] = useState(true);
  const [isRouteLoading, setIsRouteLoading] = useState(false);
  const [routes, setRoutes] = useState<WithdrawRoute[]>([]);
  const [isLoadingRoutes, setIsLoadingRoutes] = useState(false);
  const [editingRouteTo, setEditingRouteTo] = useState<string | null>(null);

  const [delegations, setDelegations] = useState<{ delegatee: string; vesting_shares: string }[]>([]);
  const [isLoadingDelegations, setIsLoadingDelegations] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const ratio = vestingRatio ?? 0;
  const vestingShares = parseChainAmount(accountData?.vesting_shares);
  const delegatedShares = parseChainAmount(accountData?.delegated_vesting_shares);
  const availableShares = Math.max(0, vestingShares - delegatedShares);
  const availableSp = vestsToSteem(availableShares, ratio);
  const withdrawRate = parseChainAmount(accountData?.vesting_withdraw_rate);
  const withdrawRateSp = vestsToSteem(
    withdrawRate,
    vestingRatio ?? VESTS_FALLBACK_RATIO,
  );
  const isPoweringDown = withdrawRate > 0;

  const editedDelegation = editingDelegatee
    ? delegations.find((item) => item.delegatee === editingDelegatee)
    : undefined;
  const editedDelegationShares = editedDelegation
    ? parseChainAmount(editedDelegation.vesting_shares)
    : 0;
  const editedDelegationSp = vestsToSteem(
    editedDelegationShares,
    vestingRatio ?? VESTS_FALLBACK_RATIO,
  );
  // When editing, the currently delegated amount can be reused in the new
  // delegation, so it counts toward the maximum.
  const maxDelegatableShares = availableShares + editedDelegationShares;
  const maxDelegatableSp = availableSp + editedDelegationSp;

  const loadDelegations = async () => {
    setIsLoadingDelegations(true);
    try {
      setDelegations(await fetchOutgoingDelegations(client, accountName));
    } catch (err) {
      setDelegations([]);
      setErrorMsg(
        `Failed to load delegations: ${(err as Error).message}. Try refreshing or switching nodes.`,
      );
    } finally {
      setIsLoadingDelegations(false);
    }
  };

  const loadRoutes = async () => {
    setIsLoadingRoutes(true);
    try {
      setRoutes(await fetchWithdrawRoutes(client, accountName));
    } catch (err) {
      setRoutes([]);
      setErrorMsg(
        `Failed to load power-down routes: ${(err as Error).message}. Try refreshing or switching nodes.`,
      );
    } finally {
      setIsLoadingRoutes(false);
    }
  };

  useEffect(() => {
    if (subTab === "delegate") loadDelegations();
    if (subTab === "routes") loadRoutes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, client, accountName]);

  const toVests = (
    value: string,
    unit: AmountUnit,
    label: string,
    includeEditedDelegation = false,
  ): string => {
    const capShares = includeEditedDelegation
      ? maxDelegatableShares
      : availableShares;
    const capSp = includeEditedDelegation ? maxDelegatableSp : availableSp;
    if (unit === "VESTS") {
      return formatAssetAmount(value, "VESTS", {
        max: capShares,
        label,
      });
    }
    if (!ratio) {
      throw new Error("Vesting ratio is not loaded yet. Please refresh and try again.");
    }
    const sp = Number(value);
    if (!Number.isFinite(sp) || sp <= 0) {
      throw new Error(`${label} must be greater than zero.`);
    }
    if (sp > capSp + 1e-9) {
      throw new Error(
        `${label} exceeds ${
          includeEditedDelegation ? "the maximum" : "your available"
        } ${capSp.toFixed(3)} SP${
          includeEditedDelegation ? " (including the current delegation)" : ""
        }.`,
      );
    }
    return `${steemToVests(sp, ratio).toFixed(6)} VESTS`;
  };

  const handlePowerUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsPowerUpLoading(true);
    try {
      const balance = parseChainAmount(accountData?.balance);
      const formattedAmount = formatAssetAmount(powerupAmount, "STEEM", {
        max: balance,
        label: "Power-up amount",
      });

      await onBroadcast(
        () => steemOps.powerUp(accountName, accountName, formattedAmount),
        `Powered up ${formattedAmount} into Steem Power`,
        {
          role: "active",
          confirm: {
            title: "Confirm power up",
            description:
              `Liquid ${assetSymbol("STEEM")} will be converted into Steem Power. Powering down later takes 4 weeks.`,
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "Amount", value: formattedAmount, mono: true },
              { label: "Result", value: "Steem Power (locked)" },
            ],
            confirmLabel: "Power Up",
          },
        },
      );
      setPowerupAmount("");
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsPowerUpLoading(false);
    }
  };

  const handlePowerDown = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsPowerDownLoading(true);
    try {
      const formattedVests = toVests(powerdownAmount, powerdownUnit, "Power-down amount");
      const powerdownSp = vestsToSteem(
        parseChainAmount(formattedVests),
        vestingRatio ?? VESTS_FALLBACK_RATIO,
      );
      const formattedSp = `${formatNumber(powerdownSp, numberFormat, 3)} SP`;

      await onBroadcast(
        () => steemOps.powerDown(accountName, formattedVests),
        `Power down of ${formattedSp} initiated`,
        {
          role: "active",
          confirm: {
            title: "Confirm power down",
            description:
              "Your Steem Power will be converted to liquid " +
                `${assetSymbol("STEEM")} in 4 weekly instalments. You can cancel the power down at any time before it completes.`,
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "Amount", value: formattedSp, mono: true },
              { label: "Duration", value: "4 weeks" },
            ],
            danger: true,
            confirmLabel: "Start Power Down",
          },
        },
      );
      setPowerdownAmount("");
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsPowerDownLoading(false);
    }
  };

  const handleCancelPowerDown = async () => {
    setErrorMsg("");
    try {
      await onBroadcast(
        () => steemOps.powerDown(accountName, "0.000000 VESTS"),
        "Power down cancelled",
        {
          role: "active",
          confirm: {
            title: "Cancel active power down?",
            description:
              "The remaining Steem Power will stay powered up and no further weekly withdrawals will occur.",
            details: [
              { label: "Account", value: `@${accountName}` },
              {
                label: "Weekly rate",
                value: `${formatNumber(withdrawRateSp, numberFormat, 3)} SP`,
                mono: true,
              },
            ],
            confirmLabel: "Cancel Power Down",
          },
        },
      );
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleDelegate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsDelegateLoading(true);
    try {
      const to = assertAccountName(delegateTo, "Delegatee");
      if (to === accountName) {
        throw new Error("You cannot delegate to yourself.");
      }
      const isEdit = editingDelegatee !== null;
      if (isEdit && to !== editingDelegatee) {
        throw new Error(
          "The delegatee cannot be changed while editing. Cancel the edit to create a new delegation.",
        );
      }
      const formattedVests = toVests(
        delegateAmount,
        delegateUnit,
        "Delegation amount",
        true,
      );
      const delegatedSp = vestsToSteem(
        parseChainAmount(formattedVests),
        vestingRatio ?? VESTS_FALLBACK_RATIO,
      );
      const formattedSp = `${formatNumber(delegatedSp, numberFormat, 3)} SP`;

      await onBroadcast(
        () => steemOps.delegate(accountName, to, formattedVests),
        isEdit
          ? `Updated delegation to @${to}: ${formattedSp}`
          : `Delegated ${formattedSp} to @${to}`,
        {
          role: "active",
          confirm: {
            title: isEdit ? "Confirm delegation update" : "Confirm delegation",
            description: isEdit
              ? `This replaces your existing delegation to @${to}. Delegated Steem Power still belongs to you, but its voting and resource credits are used by the delegatee.`
              : "Delegated Steem Power still belongs to you but its voting and resource credits are used by the delegatee. Undelegating takes 5 days to return.",
            details: [
              { label: "Delegator", value: `@${accountName}` },
              { label: "Delegatee", value: `@${to}` },
              {
                label: isEdit ? "New amount" : "Amount",
                value: formattedSp,
                mono: true,
              },
            ],
            confirmLabel: isEdit ? "Update Delegation" : "Delegate",
          },
        },
      );
      setEditingDelegatee(null);
      setDelegateTo("");
      setDelegateAmount("");
      await loadDelegations();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsDelegateLoading(false);
    }
  };

  const handleUndelegate = async (delegatee: string) => {
    setErrorMsg("");
    try {
      await onBroadcast(
        () => steemOps.delegate(accountName, delegatee, "0.000000 VESTS"),
        `Removed delegation to @${delegatee}`,
        {
          role: "active",
          confirm: {
            title: "Remove delegation?",
            description:
              "The delegation will be removed. Steem Power returns to you after a 5-day cooldown.",
            details: [
              { label: "Delegatee", value: `@${delegatee}` },
              { label: "New delegation", value: "0.000 SP", mono: true },
            ],
            danger: true,
            confirmLabel: "Undelegate",
          },
        },
      );
      await loadDelegations();
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleEditDelegation = (delegation: {
    delegatee: string;
    vesting_shares: string;
  }) => {
    const sp = vestsToSteem(
      parseChainAmount(delegation.vesting_shares),
      vestingRatio ?? VESTS_FALLBACK_RATIO,
    );
    setEditingDelegatee(delegation.delegatee);
    setDelegateTo(delegation.delegatee);
    setDelegateUnit("SP");
    setDelegateAmount(sp.toFixed(3));
    setErrorMsg("");
    requestAnimationFrame(() => {
      delegateAmountRef.current?.focus();
      delegateAmountRef.current?.select();
    });
  };

  const cancelEditDelegation = () => {
    setEditingDelegatee(null);
    setDelegateTo("");
    setDelegateAmount("");
    setDelegateUnit("SP");
  };

  const handleSetRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsRouteLoading(true);
    try {
      const to = assertAccountName(routeTo, "Route account");
      const isEdit = editingRouteTo !== null;
      if (isEdit && to !== editingRouteTo) {
        throw new Error(
          "The route account cannot be changed while editing. Cancel the edit to create a new route.",
        );
      }
      const percentInput = Number(routePercent);
      if (
        !Number.isFinite(percentInput) ||
        percentInput < 1 ||
        percentInput > 100
      ) {
        throw new Error("Percentage must be between 1% and 100%.");
      }
      // The chain stores this as basis points: 1% = 100, 100% = 10000.
      const percentVal = Math.round(percentInput * 100);
      if (percentVal < 1 || percentVal > 10000) {
        throw new Error("Percentage must be between 1% and 100%.");
      }
      const percentLabel = `${Number(percentInput.toFixed(2))}%`;

      await onBroadcast(
        () => steemOps.setRoute(accountName, to, percentVal, routeAuto),
        `${isEdit ? "Updated" : "Set"} power-down route: ${percentLabel} to @${to}`,
        {
          role: "active",
          confirm: {
            title: isEdit
              ? "Confirm route update"
              : "Confirm power-down route",
            description: isEdit
              ? `This replaces your existing power-down route to @${to}.`
              : "This route sends a percentage of your future power-down payouts to another account.",
            details: [
              { label: "From", value: `@${accountName}` },
              { label: "To", value: `@${to}` },
              { label: "Share", value: percentLabel },
              { label: "Auto-vest", value: routeAuto ? "Yes (as SP)" : `No (as liquid ${assetSymbol("STEEM")})` },
            ],
            requirePassword: true,
            confirmLabel: isEdit ? "Update Route" : "Set Route",
          },
        },
      );
      setEditingRouteTo(null);
      setRouteTo("");
      setRoutePercent("100");
      await loadRoutes();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsRouteLoading(false);
    }
  };

  const handleEditRoute = (route: WithdrawRoute) => {
    setEditingRouteTo(route.to_account);
    setRouteTo(route.to_account);
    setRoutePercent(String(route.percent / 100));
    setRouteAuto(route.auto_vest);
    setErrorMsg("");
    requestAnimationFrame(() => {
      document
        .getElementById("route-form")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  const cancelEditRoute = () => {
    setEditingRouteTo(null);
    setRouteTo("");
    setRoutePercent("100");
    setRouteAuto(true);
  };

  const handleRemoveRoute = async (route: WithdrawRoute) => {
    setErrorMsg("");
    setIsRouteLoading(true);
    try {
      await onBroadcast(
        () => steemOps.setRoute(accountName, route.to_account, 0, route.auto_vest),
        `Removed power-down route to @${route.to_account}`,
        {
          role: "active",
          confirm: {
            title: "Remove power-down route?",
            description:
              "Future power-down payouts will no longer be routed to this account.",
            details: [
              { label: "From", value: `@${accountName}` },
              { label: "To", value: `@${route.to_account}` },
              { label: "New share", value: "0%" },
            ],
            danger: true,
            requirePassword: true,
            confirmLabel: "Remove Route",
          },
        },
      );
      if (editingRouteTo === route.to_account) cancelEditRoute();
      await loadRoutes();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsRouteLoading(false);
    }
  };

  return (
    <div className="page-body">
      <div className="tab-segmented tab-segmented--main">
        <button className={`tab-segmented-btn ${subTab === "up" ? "active" : ""}`} onClick={() => setSubTab("up")}>
          <Zap size={15} aria-hidden="true" />
          Power Up
        </button>
        <button className={`tab-segmented-btn ${subTab === "down" ? "active" : ""}`} onClick={() => setSubTab("down")}>
          <TrendingDown size={15} aria-hidden="true" />
          Power Down
        </button>
        <button className={`tab-segmented-btn ${subTab === "delegate" ? "active" : ""}`} onClick={() => setSubTab("delegate")}>
          <Users size={15} aria-hidden="true" />
          Delegate
        </button>
        <button className={`tab-segmented-btn ${subTab === "routes" ? "active" : ""}`} onClick={() => setSubTab("routes")}>
          <Navigation size={15} aria-hidden="true" />
          Routes
        </button>
      </div>

      <div className="page-grid page-grid-main-side">
        <div className="compact-form-container">
        {errorMsg && (
          <div className="inline-alert danger" style={{ marginBottom: 16 }}>
            <AlertTriangle size={14} />
            <span>{errorMsg}</span>
          </div>
        )}

        {subTab === "up" && (
          <div className="glass-card">
            <h3 className="card-title">
              <Zap size={18} style={{ color: "var(--primary)" }} />
              Power Up (Lock {assetSymbol("STEEM")})
            </h3>
            <form onSubmit={handlePowerUp}>
              <div className="form-group">
                <label>Amount in {assetSymbol("STEEM")}</label>
                <div className="input-container">
                  <span
                    className="balance-amount"
                    style={{ position: "absolute", right: "16px", color: "var(--text-muted)", fontSize: "0.82rem" }}
                  >
                    Available:{" "}
                    <PrivateAmount>
                      {formatNumber(parseChainAmount(accountData?.balance), numberFormat, 3)}
                    </PrivateAmount>{" "}
                    {assetSymbol("STEEM")}
                  </span>
                  <input
                    type="number"
                    step="0.001"
                    min="0.001"
                    className="form-control form-control-no-icon"
                    placeholder="e.g. 50.000"
                    value={powerupAmount}
                    onChange={(e) => setPowerupAmount(e.target.value)}
                    required
                  />
                </div>
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: "100%", marginTop: "10px" }}
                disabled={isPowerUpLoading}
              >
                {isPowerUpLoading ? "Broadcasting…" : "Review & Power Up"}
              </button>
            </form>
          </div>
        )}

        {subTab === "down" && (
          <div className="glass-card">
            <h3 className="card-title">
              <TrendingDown size={18} style={{ color: "var(--error)" }} />
              Power Down (Unlock SP)
            </h3>
            <form onSubmit={handlePowerDown} className="form-grid">
              <div className="form-group">
                <label>Amount Unit</label>
                <select
                  className="select-control"
                  value={powerdownUnit}
                  onChange={(e) => setPowerdownUnit(e.target.value as AmountUnit)}
                >
                  <option value="SP">Steem Power (SP)</option>
                  <option value="VESTS">VESTS (raw chain unit)</option>
                </select>
              </div>
              <div className="form-group">
                <label>Amount in {powerdownUnit}</label>
                <div className="input-container">
                  <span
                    className="balance-amount"
                    style={{ position: "absolute", right: "16px", color: "var(--text-muted)", fontSize: "0.82rem" }}
                  >
                    Available:{" "}
                    <PrivateAmount>
                      {powerdownUnit === "SP"
                        ? `${formatNumber(availableSp, numberFormat, 3)} SP`
                        : `${formatNumber(availableShares, numberFormat, 6)} VESTS`}
                    </PrivateAmount>
                  </span>
                  <input
                    type="number"
                    step={powerdownUnit === "SP" ? "0.001" : "0.000001"}
                    min={powerdownUnit === "SP" ? "0.001" : "0.000001"}
                    className="form-control form-control-no-icon"
                    placeholder={powerdownUnit === "SP" ? "e.g. 100.000" : "e.g. 10000.000000"}
                    value={powerdownAmount}
                    onChange={(e) => setPowerdownAmount(e.target.value)}
                    required
                  />
                </div>
              </div>
              <button
                type="submit"
                className="btn btn-danger"
                style={{ width: "100%", marginTop: "10px" }}
                disabled={isPowerDownLoading}
              >
                {isPowerDownLoading ? "Broadcasting…" : "Review & Start Power Down"}
              </button>
            </form>

            {isPoweringDown && (
              <div style={{ marginTop: 16 }}>
                <div className="inline-alert warning">
                  <AlertTriangle size={14} />
                  <span>
                    Active power down:{" "}
                    <PrivateAmount>
                      {formatNumber(withdrawRateSp, numberFormat, 3)}
                    </PrivateAmount>{" "}
                    SP per week. Next payout{" "}
                    {accountData?.next_vesting_withdrawal ?? "—"}.
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  style={{ width: "100%", marginTop: 10, borderColor: "var(--error)", color: "var(--error)" }}
                  onClick={handleCancelPowerDown}
                >
                  <XCircle size={14} style={{ marginRight: 6 }} />
                  Cancel Active Power Down
                </button>
              </div>
            )}

            <div className="badge badge-warning" style={{ marginTop: "16px", width: "100%", gap: "6px", fontSize: "0.78rem" }}>
              <AlertTriangle size={14} />
              Power down distributes liquid {assetSymbol("STEEM")} over 4 weekly instalments.
            </div>
          </div>
        )}

        {subTab === "delegate" && (
          <div className="glass-card">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginBottom: 14,
              }}
            >
              <h3 className="card-title" style={{ margin: 0 }}>
                <Users size={18} style={{ color: "var(--secondary)" }} />
                {editingDelegatee
                  ? `Edit Delegation to @${editingDelegatee}`
                  : "Delegate Steem Power"}
              </h3>
              {editingDelegatee && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={cancelEditDelegation}
                >
                  Cancel edit
                </button>
              )}
            </div>
            <form onSubmit={handleDelegate} className="form-grid">
              <div className="form-group form-span-2">
                <label>Delegatee Account Name</label>
                <div className="input-container">
                  <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                  <input
                    className="form-control"
                    placeholder="e.g. bob"
                    value={delegateTo}
                    onChange={(e) => setDelegateTo(e.target.value.toLowerCase().trim())}
                    readOnly={editingDelegatee !== null}
                    required
                  />
                </div>
                {editingDelegatee && (
                  <span className="field-hint">
                    Editing @{editingDelegatee}. The delegatee is locked; cancel
                    the edit to delegate to someone else.
                  </span>
                )}
              </div>

              <div className="form-group">
                <label>Amount Unit</label>
                <select
                  className="select-control"
                  value={delegateUnit}
                  onChange={(e) => setDelegateUnit(e.target.value as AmountUnit)}
                >
                  <option value="SP">Steem Power (SP)</option>
                  <option value="VESTS">VESTS (raw chain unit)</option>
                </select>
              </div>

              <div className="form-group">
                <label>Amount in {delegateUnit}</label>
                <div className="input-container">
                  <span
                    className="balance-amount"
                    style={{ position: "absolute", right: "16px", color: "var(--text-muted)", fontSize: "0.82rem" }}
                  >
                    {editingDelegatee ? "Max for this edit:" : "Available:"}{" "}
                    <PrivateAmount>
                      {delegateUnit === "SP"
                        ? `${formatNumber(maxDelegatableSp, numberFormat, 3)} SP`
                        : `${formatNumber(maxDelegatableShares, numberFormat, 6)} VESTS`}
                    </PrivateAmount>
                  </span>
                  <input
                    ref={delegateAmountRef}
                    type="number"
                    step={delegateUnit === "SP" ? "0.001" : "0.000001"}
                    min={delegateUnit === "SP" ? "0.001" : "0.000001"}
                    className="form-control form-control-no-icon"
                    placeholder={delegateUnit === "SP" ? "e.g. 100.000" : "e.g. 50000.000000"}
                    value={delegateAmount}
                    onChange={(e) => setDelegateAmount(e.target.value)}
                    required
                  />
                </div>
              </div>

              <button
                type="submit"
                className="btn btn-outline"
                style={{ width: "100%", marginTop: "10px", borderColor: "var(--secondary)", color: "var(--secondary)" }}
                disabled={isDelegateLoading}
              >
                {isDelegateLoading
                  ? "Broadcasting…"
                  : editingDelegatee
                    ? "Review & Update Delegation"
                    : "Review & Delegate"}
              </button>
            </form>

            <div style={{ marginTop: 24, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <h4 style={{ fontSize: "0.9rem", margin: 0 }}>Active Outgoing Delegations</h4>
                <button
                  type="button"
                  className="theme-toggle"
                  onClick={loadDelegations}
                  disabled={isLoadingDelegations}
                  title="Refresh delegations"
                >
                  <RefreshCw size={14} style={{ animation: isLoadingDelegations ? "spin 1s linear infinite" : "none" }} />
                </button>
              </div>
              {delegations.length === 0 ? (
                <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                  No outgoing delegations.
                </p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {delegations.map((delegation) => {
                    const sp = vestsToSteem(
                      parseChainAmount(delegation.vesting_shares),
                      vestingRatio ?? VESTS_FALLBACK_RATIO,
                    );
                    return (
                      <div key={delegation.delegatee} className="withdrawal-row">
                        <div>
                          <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>@{delegation.delegatee}</div>
                          <div
                            className="balance-amount"
                            style={{
                              fontSize: "0.72rem",
                              color: "var(--text-muted)",
                              marginTop: 4,
                            }}
                          >
                            <PrivateAmount>
                              {formatNumber(sp, numberFormat, 3)} SP · {delegation.vesting_shares}
                            </PrivateAmount>
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={{ borderColor: "var(--secondary)", color: "var(--secondary)" }}
                            onClick={() => handleEditDelegation(delegation)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={{ borderColor: "var(--error)", color: "var(--error)" }}
                            onClick={() => handleUndelegate(delegation.delegatee)}
                          >
                            Undelegate
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {subTab === "routes" && (
          <div className="glass-card">
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginBottom: 14,
              }}
            >
              <h3 className="card-title" style={{ margin: 0 }}>
                <Navigation size={18} />
                {editingRouteTo
                  ? `Edit Route to @${editingRouteTo}`
                  : "Configure Power-down Routes"}
              </h3>
              {editingRouteTo && (
                <button
                  type="button"
                  className="btn-link"
                  onClick={cancelEditRoute}
                >
                  Cancel edit
                </button>
              )}
            </div>
            <form id="route-form" onSubmit={handleSetRoute} className="form-grid">
              <div className="form-group">
                <label>Route To Account</label>
                <div className="input-container">
                  <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                  <input
                    className="form-control"
                    placeholder="e.g. trust-wallet"
                    value={routeTo}
                    onChange={(e) => setRouteTo(e.target.value.toLowerCase().trim())}
                    readOnly={editingRouteTo !== null}
                    required
                  />
                </div>
                {editingRouteTo && (
                  <span className="field-hint">
                    Editing @{editingRouteTo}. Cancel the edit to create a new
                    route.
                  </span>
                )}
              </div>

              <div className="form-group">
                <label>Percentage Share (%)</label>
                <div className="input-container">
                  <span style={{ position: "absolute", right: "16px", color: "var(--text-muted)", fontSize: "0.82rem" }}>
                    1% – 100%
                  </span>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    step="0.01"
                    inputMode="decimal"
                    className="form-control form-control-no-icon"
                    placeholder="e.g. 50"
                    value={routePercent}
                    onChange={(e) => setRoutePercent(e.target.value)}
                    required
                  />
                </div>
                <span className="field-hint">
                  Enter 1–100%. The app converts it to the on-chain basis-point
                  value automatically.
                </span>
              </div>

              <div className="form-group form-span-2" style={{ margin: "12px 0 16px 0" }}>
                <div
                  className={`switch-group ${routeAuto ? "checked" : ""}`}
                  onClick={() => setRouteAuto(!routeAuto)}
                >
                  <div className="switch-track">
                    <span className="switch-thumb"></span>
                  </div>
                  <span style={{ fontSize: "0.88rem", fontWeight: 500 }}>
                    Auto-Vest (route as SP instead of liquid {assetSymbol("STEEM")})
                  </span>
                </div>
              </div>

              <button
                type="submit"
                className="btn btn-secondary"
                style={{ width: "100%" }}
                disabled={isRouteLoading}
              >
                {isRouteLoading
                  ? "Broadcasting…"
                  : editingRouteTo
                    ? "Review & Update Route"
                    : "Review & Set Route"}
              </button>
            </form>

            <div style={{ marginTop: 24, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <h4 style={{ fontSize: "0.9rem", margin: 0 }}>Active Power-down Routes</h4>
                <button
                  type="button"
                  className="theme-toggle"
                  onClick={loadRoutes}
                  disabled={isLoadingRoutes}
                  title="Refresh routes"
                >
                  <RefreshCw size={14} style={{ animation: isLoadingRoutes ? "spin 1s linear infinite" : "none" }} />
                </button>
              </div>
              {routes.length === 0 ? (
                <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                  No active power-down routes.
                </p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {routes.map((route) => {
                    const share = route.percent / 100;
                    return (
                      <div key={`${route.to_account}-${route.id}`} className="withdrawal-row">
                        <div>
                          <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>@{route.to_account}</div>
                          <div className="balance-amount" style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                            {formatNumber(share, numberFormat, 2)}% · {route.auto_vest ? "as SP" : `as liquid ${assetSymbol("STEEM")}`}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={{ borderColor: "var(--secondary)", color: "var(--secondary)" }}
                            onClick={() => handleEditRoute(route)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={{ borderColor: "var(--error)", color: "var(--error)" }}
                            onClick={() => handleRemoveRoute(route)}
                            disabled={isRouteLoading}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
        </div>

        <aside className="page-stack">
          <div className="glass-card">
            <h3 className="card-title">
              <Zap size={18} style={{ color: "var(--primary)" }} />
              Power Snapshot
            </h3>
            <div className="summary-list">
              <div className="summary-row">
                <span className="summary-row-label">Steem Power</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(vestsToSteem(vestingShares, ratio), numberFormat, 3)}
                  </PrivateAmount>{" "}
                  SP
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Available to delegate</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(availableSp, numberFormat, 3)}
                  </PrivateAmount>{" "}
                  SP
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Delegated out</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(vestsToSteem(delegatedShares, ratio), numberFormat, 3)}
                  </PrivateAmount>{" "}
                  SP
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Power-down</span>
                <span
                  className="summary-row-value"
                  style={{
                    color: isPoweringDown ? "var(--warning)" : "var(--success)",
                  }}
                >
                  {isPoweringDown ? "Active" : "None"}
                </span>
              </div>
            </div>
          </div>

          <div className="glass-card">
            <h3 className="card-title">
              <AlertTriangle size={18} style={{ color: "var(--warning)" }} />
              4-Week Rule
            </h3>
            <p
              style={{
                fontSize: "0.8rem",
                color: "var(--text-secondary)",
                lineHeight: 1.55,
              }}
            >
              Steem Power unlocks in 4 equal weekly instalments. You can cancel
              an active power-down at any time before the final payout.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
};
