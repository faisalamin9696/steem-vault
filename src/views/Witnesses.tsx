import React, { useEffect, useState } from "react";
import {
  ShieldCheck,
  Search,
  Award,
  Play,
  RefreshCw,
  AlertTriangle,
  Vote,
  UserX,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Users,
  Server,
} from "lucide-react";
import { Client } from "../lib/steemClient";
import { Avatar } from "../components/Avatar";
import { BroadcastFn, WitnessInfo } from "../types";
import {
  fetchAccount,
  fetchAccountWitnessState,
  fetchWitnessByAccount,
  fetchWitnesses,
  microVestsToSp,
  steemOps,
} from "../lib/steem";
import { assetSymbol, steemNullKey } from "../lib/network";
import {
  assertAccountName,
  assertPublicKey,
  assetAmountInput,
  formatAssetAmount,
  isValidNodeUrl,
} from "../lib/validation";

interface WitnessesProps {
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  vestingRatio: number | null;
}

const PAGE_SIZE = 20;

const Pagination: React.FC<{
  page: number;
  totalItems: number;
  onChange: (page: number) => void;
}> = ({ page, totalItems, onChange }) => {
  const totalPages = Math.max(1, Math.ceil(totalItems / PAGE_SIZE));
  if (totalItems <= PAGE_SIZE) return null;

  const start = (page - 1) * PAGE_SIZE + 1;
  const end = Math.min(totalItems, page * PAGE_SIZE);

  return (
    <div className="pagination-bar">
      <span className="pagination-info">
        Showing {start}–{end} of {totalItems}
      </span>
      <div className="pagination-controls">
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => onChange(page - 1)}
          disabled={page <= 1}
        >
          <ChevronLeft size={14} style={{ marginRight: 4 }} />
          Previous
        </button>
        <span className="pagination-page">
          Page {page} of {totalPages}
        </span>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          onClick={() => onChange(page + 1)}
          disabled={page >= totalPages}
        >
          Next
          <ChevronRight size={14} style={{ marginLeft: 4 }} />
        </button>
      </div>
    </div>
  );
};

export const Witnesses: React.FC<WitnessesProps> = ({
  onBroadcast,
  client,
  accountName,
  vestingRatio,
}) => {
  const [subTab, setSubTab] = useState<"list" | "my" | "proxy" | "node">("list");

  const [witnesses, setWitnesses] = useState<WitnessInfo[]>([]);
  const [myVotes, setMyVotes] = useState<string[]>([]);
  const [proxy, setProxy] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [targetWitness, setTargetWitness] = useState("");
  const [targetProxy, setTargetProxy] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitLoading, setIsSubmitLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [page, setPage] = useState(1);
  const [myPage, setMyPage] = useState(1);

  const [isRegistered, setIsRegistered] = useState(false);
  const [isSigningEnabled, setIsSigningEnabled] = useState(false);
  const [witnessUrl, setWitnessUrl] = useState("");
  const [signingKey, setSigningKey] = useState("");
  const [creationFee, setCreationFee] = useState("3.000");
  const [maxBlockSize, setMaxBlockSize] = useState("65536");
  const [sbdInterest, setSbdInterest] = useState("0");

  const fetchAll = async () => {
    setIsLoading(true);
    setErrorMsg("");
    try {
      const [topWitnesses, state] = await Promise.all([
        fetchWitnesses(client),
        fetchAccountWitnessState(client, accountName),
      ]);

      const voteSet = new Set(state.witnessVotes.map((name) => name.toLowerCase()));
      const formatted = topWitnesses.map((witness) => ({
        ...witness,
        voted: voteSet.has(witness.owner.toLowerCase()),
      }));

      const missing = state.witnessVotes.filter(
        (name) => !formatted.some((witness) => witness.owner.toLowerCase() === name.toLowerCase()),
      );
      const extra = (
        await Promise.all(missing.map((name) => fetchWitnessByAccount(client, name)))
      )
        .filter((witness): witness is WitnessInfo => Boolean(witness))
        .map((witness) => ({ ...witness, voted: true }));

      setWitnesses([...formatted, ...extra]);
      setMyVotes(state.witnessVotes);
      setProxy(state.proxy);

      const self = await fetchWitnessByAccount(client, accountName);
      setIsRegistered(Boolean(self));
      if (self) {
        const onChainKey = self.signing_key || "";
        const signingDisabled =
          onChainKey.trim().toUpperCase() === steemNullKey().toUpperCase();
        setIsSigningEnabled(!signingDisabled);
        setWitnessUrl(self.url);
        setSigningKey(signingDisabled ? "" : onChainKey);
        const onChainFee = assetAmountInput(self.props.account_creation_fee);
        setCreationFee(Number(onChainFee) > 0 ? onChainFee : "3.000");
        setMaxBlockSize(String(self.props.maximum_block_size));
        setSbdInterest((self.props.sbd_interest_rate / 100).toString());
      } else {
        setIsSigningEnabled(false);
      }
    } catch (err) {
      setErrorMsg(
        `Failed to load witnesses from this node: ${(err as Error).message}. Try another node.`,
      );
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, accountName]);

  useEffect(() => {
    setPage(1);
  }, [searchQuery]);

  const handleVoteWitness = async (witnessOwner: string, approve: boolean) => {
    setErrorMsg("");
    setIsSubmitLoading(true);
    try {
      const witnessName = assertAccountName(witnessOwner, "Witness name");
      if (proxy) {
        throw new Error(
          `Witness voting is delegated to @${proxy}. Clear the proxy before voting directly.`,
        );
      }
      const alreadyVoted = myVotes.some(
        (name) => name.toLowerCase() === witnessName,
      );
      if (approve && !alreadyVoted && myVotes.length >= 30) {
        throw new Error(
          "Steem allows at most 30 witness votes per account. Remove a vote before adding another.",
        );
      }
      const witness = await fetchWitnessByAccount(client, witnessName);
      if (!witness) {
        throw new Error(`@${witnessName} is not a registered Steem witness.`);
      }
      // `get_witness_by_account` has no rank field. Reuse the rank from the
      // loaded vote-ordered list instead of refetching a rankless record.
      const listedWitness = witnesses.find(
        (item) => item.owner.toLowerCase() === witnessName.toLowerCase(),
      );
      const rankLabel = listedWitness?.rank
        ? `#${listedWitness.rank}`
        : "Outside top 100";

      await onBroadcast(
        () => steemOps.voteWitness(accountName, witnessName, approve),
        approve
          ? `Voted for witness @${witnessName}`
          : `Removed vote from witness @${witnessName}`,
        {
          role: "active",
          confirm: {
            title: approve ? "Approve this witness?" : "Remove witness vote?",
            description:
              "Witness votes use your Steem Power. Each account can vote for up to 30 witnesses.",
            details: [
              { label: "Voter", value: `@${accountName}` },
              { label: "Witness", value: `@${witnessName}` },
              { label: "Current rank", value: rankLabel },
              { label: "Votes", value: witness.votes, mono: true },
              { label: "Authorization", value: "Active key only" },
            ],
            confirmLabel: approve ? "Approve Witness" : "Remove Vote",
            danger: !approve,
          },
        },
      );

      setTargetWitness("");
      await fetchAll();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSubmitLoading(false);
    }
  };

  const handleSetProxy = async (approve: boolean) => {
    setErrorMsg("");
    setIsSubmitLoading(true);
    try {
      const proxyName = approve ? assertAccountName(targetProxy, "Proxy account") : "";
      if (approve) {
        if (proxyName === accountName) {
          throw new Error("You cannot set yourself as your own witness proxy.");
        }
        const target = await fetchAccount(client, proxyName);
        if (!target) {
          throw new Error(`Proxy account @${proxyName} does not exist.`);
        }
        if (target.proxy) {
          throw new Error(
            `@${proxyName} already delegates its own witness votes to @${target.proxy}. Proxy chains are not allowed.`,
          );
        }
      }

      await onBroadcast(
        () => steemOps.setProxy(accountName, approve ? proxyName : ""),
        approve ? `Voting proxy set to @${proxyName}` : "Voting proxy cleared",
        {
          role: "active",
          confirm: {
            title: approve ? "Assign witness proxy?" : "Clear witness proxy?",
            description: approve
              ? "The proxy account will control all of your witness votes. You can clear the proxy at any time."
              : "You will regain direct control of your witness votes.",
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "Proxy", value: approve ? `@${proxyName}` : "None" },
              {
                label: "Authorization",
                value: "Active key + master password",
              },
            ],
            danger: approve,
            requirePassword: true,
            confirmLabel: approve ? "Assign Proxy" : "Clear Proxy",
          },
        },
      );

      setTargetProxy("");
      await fetchAll();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSubmitLoading(false);
    }
  };

  const handleUpdateWitnessParams = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsSubmitLoading(true);
    try {
      if (!isValidNodeUrl(witnessUrl)) {
        throw new Error("Witness URL must be a valid HTTPS URL.");
      }
      const trimmedKey = signingKey.trim();
      const isNullKey = trimmedKey.toUpperCase() === steemNullKey().toUpperCase();
      const key = isNullKey
        ? steemNullKey()
        : trimmedKey
          ? assertPublicKey(trimmedKey, "Block signing key")
          : isRegistered && !isSigningEnabled
            ? steemNullKey()
            : "";
      if (!key) {
        throw new Error("Block signing key is required.");
      }
      const fee = formatAssetAmount(creationFee, "STEEM", {
        label: "Account creation fee",
        min: 0.001,
      });

      const blockSize = Number.parseInt(maxBlockSize, 10);
      if (!Number.isInteger(blockSize) || blockSize < 128 || blockSize > 65536) {
        throw new Error("Max block size must be an integer between 128 and 65536 bytes.");
      }

      const interestPercent = Number(sbdInterest);
      if (!Number.isFinite(interestPercent) || interestPercent < 0 || interestPercent > 100) {
        throw new Error(`${assetSymbol("SBD")} interest rate must be between 0 and 100 percent.`);
      }
      const interestBasisPoints = Math.round(interestPercent * 100);

      await onBroadcast(
        () =>
          steemOps.updateWitnessParams(
            accountName,
            witnessUrl,
            key,
            fee,
            blockSize,
            interestBasisPoints,
          ),
        isRegistered ? "Witness node parameters updated" : "Witness registration broadcast",
        {
          role: "active",
          confirm: {
            title: isRegistered ? "Update witness parameters?" : "Register as a witness?",
            description:
              "This broadcasts your block signing key and witness parameters to the Steem network.",
            details: [
              { label: "Witness", value: `@${accountName}` },
              { label: "URL", value: witnessUrl },
              { label: "Signing key", value: key, mono: true },
              { label: "Creation fee", value: fee },
              { label: "Max block size", value: `${blockSize} bytes` },
              { label: `${assetSymbol("SBD")} interest`, value: `${interestPercent}% (${interestBasisPoints} bp)` },
            ],
            danger: true,
            requirePassword: true,
            confirmLabel: isRegistered ? "Broadcast Update" : "Register Witness",
          },
        },
      );
      await fetchAll();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSubmitLoading(false);
    }
  };

  const handleToggleWitnessSigning = async (enable: boolean) => {
    setErrorMsg("");
    setIsSubmitLoading(true);
    try {
      if (!isValidNodeUrl(witnessUrl)) {
        throw new Error("Witness URL must be a valid HTTPS URL.");
      }
      const fee = formatAssetAmount(creationFee, "STEEM", {
        label: "Account creation fee",
        min: 0.001,
      });

      const blockSize = Number.parseInt(maxBlockSize, 10);
      if (!Number.isInteger(blockSize) || blockSize < 128 || blockSize > 65536) {
        throw new Error("Max block size must be an integer between 128 and 65536 bytes.");
      }

      const interestPercent = Number(sbdInterest);
      if (!Number.isFinite(interestPercent) || interestPercent < 0 || interestPercent > 100) {
        throw new Error(`${assetSymbol("SBD")} interest rate must be between 0 and 100 percent.`);
      }
      const interestBasisPoints = Math.round(interestPercent * 100);

      let key = steemNullKey();
      if (enable) {
        const trimmed = signingKey.trim();
        if (!trimmed || trimmed.toUpperCase() === steemNullKey().toUpperCase()) {
          throw new Error(
            "Enter your real block signing public key to enable the node.",
          );
        }
        key = assertPublicKey(trimmed, "Block signing key");
      }

      await onBroadcast(
        () =>
          steemOps.updateWitnessParams(
            accountName,
            witnessUrl,
            key,
            fee,
            blockSize,
            interestBasisPoints,
          ),
        enable ? "Witness node enabled" : "Witness node disabled",
        {
          role: "active",
          confirm: {
            title: enable ? "Enable witness node?" : "Disable witness node?",
            description: enable
              ? "This broadcasts your real block signing key and resumes block production."
              : "This broadcasts the null signing key. Your node stops signing blocks until you enable it again.",
            details: [
              { label: "Witness", value: `@${accountName}` },
              { label: "URL", value: witnessUrl },
              {
                label: "Signing key",
                value: enable ? key : "Disabled (null key)",
                mono: true,
              },
            ],
            danger: !enable,
            requirePassword: true,
            confirmLabel: enable ? "Enable Node" : "Disable Node",
          },
        },
      );
      await fetchAll();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSubmitLoading(false);
    }
  };

  const filteredWitnesses = witnesses.filter((witness) =>
    witness.owner.toLowerCase().includes(searchQuery.toLowerCase()),
  );

  const myWitnessList = witnesses.filter((witness) =>
    myVotes.some((vote) => vote.toLowerCase() === witness.owner.toLowerCase()),
  );

  const totalPages = Math.max(1, Math.ceil(filteredWitnesses.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedWitnesses = filteredWitnesses.slice(
    (safePage - 1) * PAGE_SIZE,
    safePage * PAGE_SIZE,
  );

  const myTotalPages = Math.max(1, Math.ceil(myWitnessList.length / PAGE_SIZE));
  const mySafePage = Math.min(myPage, myTotalPages);
  const pagedMyWitnesses = myWitnessList.slice(
    (mySafePage - 1) * PAGE_SIZE,
    mySafePage * PAGE_SIZE,
  );

  const renderVoteButton = (witness: WitnessInfo) => (
    <button
      className={`btn btn-sm ${witness.voted ? "btn-danger" : "btn-outline"}`}
      onClick={() => handleVoteWitness(witness.owner, !witness.voted)}
      disabled={isSubmitLoading}
    >
      {witness.voted ? (
        <>
          <UserX size={13} style={{ marginRight: 4 }} />
          Unvote
        </>
      ) : (
        <>
          <Vote size={13} style={{ marginRight: 4 }} />
          Vote
        </>
      )}
    </button>
  );

  return (
    <div className="page-content">
      <div className="tab-segmented tab-segmented--sub">
        <button className={`tab-segmented-btn ${subTab === "list" ? "active" : ""}`} onClick={() => setSubTab("list")}>
          <ShieldCheck size={15} aria-hidden="true" />
          Top Witnesses
        </button>
        <button className={`tab-segmented-btn ${subTab === "my" ? "active" : ""}`} onClick={() => setSubTab("my")}>
          <Vote size={15} aria-hidden="true" />
          My Votes ({myVotes.length})
        </button>
        <button className={`tab-segmented-btn ${subTab === "proxy" ? "active" : ""}`} onClick={() => setSubTab("proxy")}>
          <Users size={15} aria-hidden="true" />
          Proxy
        </button>
        <button className={`tab-segmented-btn ${subTab === "node" ? "active" : ""}`} onClick={() => setSubTab("node")}>
          <Server size={15} aria-hidden="true" />
          Node
        </button>
      </div>

      {errorMsg && (
        <div className="inline-alert danger" style={{ marginBottom: 16 }}>
          <AlertTriangle size={14} />
          <span>{errorMsg}</span>
        </div>
      )}

      {subTab === "list" && (
        <div className="glass-card">
          <div className="header-actions" style={{ marginBottom: "12px" }}>
            <div className="header-title-container">
              <h3 className="card-title" style={{ margin: "0" }}>
                <ShieldCheck size={18} />
                Top Steem Witnesses
              </h3>
              <span className="header-subtitle">
                Vote for block validators running the Steem network.
              </span>
            </div>
            <button
              className="theme-toggle"
              onClick={fetchAll}
              disabled={isLoading}
              title="Refresh witnesses"
            >
              <RefreshCw size={15} style={{ animation: isLoading ? "spin 1s linear infinite" : "none" }} />
            </button>
          </div>

          <div className="form-group" style={{ marginBottom: "16px" }}>
            <div className="input-container">
              <Search size={16} />
              <input
                className="form-control"
                placeholder="Search witness username…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          </div>

          {isLoading ? (
            <div style={{ textAlign: "center", padding: "40px 0" }}>
              <span className="spinner spinner-primary"></span>
              <p style={{ marginTop: "8px", color: "var(--text-muted)" }}>
                Fetching witnesses from the Steem network…
              </p>
            </div>
          ) : (
            <div className="table-container">
              <table className="wallet-table">
                <thead>
                  <tr>
                    <th style={{ width: "60px" }}>Rank</th>
                    <th>Witness</th>
                    <th>Version</th>
                    <th style={{ textAlign: "right" }}>Votes</th>
                    <th style={{ textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedWitnesses.map((witness) => {
                    const sp = microVestsToSp(witness.votes, vestingRatio);
                    return (
                      <tr key={witness.owner}>
                        <td>
                          <span style={{ fontWeight: "600", color: "var(--text-muted)" }}>
                            #{witness.rank ?? "—"}
                          </span>
                        </td>
                        <td>
                          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                            <Avatar username={witness.owner} size={32} />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontWeight: "600", color: "var(--text)" }}>
                                @{witness.owner}
                                {witness.voted && (
                                  <CheckCircle2 size={12} style={{ color: "var(--success)", marginLeft: 5 }} />
                                )}
                              </div>
                              <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                                Fee: {witness.props.account_creation_fee}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td>
                          <span className="badge badge-info">{witness.running_version ?? "—"}</span>
                        </td>
                        <td style={{ textAlign: "right", fontSize: "0.8rem" }}>
                          {sp !== null ? `${sp.toLocaleString(undefined, { maximumFractionDigits: 0 })} SP` : "—"}
                        </td>
                        <td style={{ textAlign: "right" }}>{renderVoteButton(witness)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!isLoading && (
            <Pagination
              page={safePage}
              totalItems={filteredWitnesses.length}
              onChange={setPage}
            />
          )}
        </div>
      )}

      {subTab === "my" && (
        <div className="glass-card">
          <h3 className="card-title">
            <Award size={18} />
            My Witness Votes ({myVotes.length}/30)
          </h3>

          {proxy && (
            <div className="inline-alert warning" style={{ marginBottom: 16 }}>
              <AlertTriangle size={14} />
              <span>
                Your witness votes are delegated to proxy @{proxy}. Individual votes
                are inactive while a proxy is set.
              </span>
            </div>
          )}

          {isLoading ? (
            <div style={{ textAlign: "center", padding: "30px 0" }}>
              <span className="spinner spinner-primary"></span>
            </div>
          ) : myWitnessList.length === 0 ? (
            <p className="empty-hint">You have not voted for any witnesses yet.</p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {pagedMyWitnesses.map((witness) => {
                const sp = microVestsToSp(witness.votes, vestingRatio);
                return (
                  <div key={witness.owner} className="withdrawal-row witness-vote-row">
                    <div className="witness-vote-main" style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                      <Avatar username={witness.owner} size={32} />
                      <div style={{ minWidth: 0 }}>
                        <div className="witness-vote-account">@{witness.owner}</div>
                        <div className="witness-vote-meta" style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                          {witness.rank ? `#${witness.rank} · ` : ""}
                          {sp !== null ? `${sp.toLocaleString(undefined, { maximumFractionDigits: 0 })} SP` : "votes unavailable"} · {witness.url || "no URL"}
                        </div>
                      </div>
                    </div>
                    {renderVoteButton(witness)}
                  </div>
                );
              })}
            </div>
          )}

          {!isLoading && (
            <Pagination
              page={mySafePage}
              totalItems={myWitnessList.length}
              onChange={setMyPage}
            />
          )}

          <div className="form-group" style={{ marginTop: 20, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
            <label>Vote for a custom witness</label>
            <div style={{ display: "flex", gap: "8px" }}>
              <div className="input-container" style={{ flex: 1 }}>
                <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                <input
                  className="form-control"
                  placeholder="e.g. active-witness"
                  value={targetWitness}
                  onChange={(e) => setTargetWitness(e.target.value.toLowerCase().trim())}
                />
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => handleVoteWitness(targetWitness, true)}
                disabled={isSubmitLoading || !targetWitness}
              >
                Vote
              </button>
            </div>
          </div>
        </div>
      )}

      {subTab === "proxy" && (
        <div className="compact-form-container">
          <div className="glass-card">
            <h3 className="card-title">
              <Award size={18} />
              Witness Voting Proxy
            </h3>

            <div className="inline-alert info" style={{ marginBottom: 16 }}>
              <AlertTriangle size={14} />
              <span>
                Current proxy: {proxy ? <strong>@{proxy}</strong> : "none (direct voting)"}
              </span>
            </div>

            <div className="form-group">
              <label>Assign voting proxy</label>
              <div style={{ display: "flex", gap: "8px" }}>
                <div className="input-container" style={{ flex: 1 }}>
                  <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                  <input
                    className="form-control"
                    placeholder="e.g. proxy-account"
                    value={targetProxy}
                    onChange={(e) => setTargetProxy(e.target.value.toLowerCase().trim())}
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleSetProxy(true)}
                  disabled={isSubmitLoading || !targetProxy}
                >
                  Set Proxy
                </button>
              </div>
              <span className="field-hint">
                The proxy account will vote for witnesses on your behalf. Proxy chains
                are not allowed by the chain.
              </span>
            </div>

            <button
              type="button"
              className="btn btn-outline btn-sm"
              style={{ width: "100%", marginTop: "12px", borderColor: "var(--error)", color: "var(--error)" }}
              onClick={() => handleSetProxy(false)}
              disabled={isSubmitLoading || !proxy}
            >
              Clear Proxy Authority
            </button>
          </div>
        </div>
      )}

      {subTab === "node" && (
        <div className="compact-form-container">
          <div className="glass-card">
            <h3 className="card-title">
              <Play size={18} />
              Witness Node Parameters
            </h3>

            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 16 }}>
              <Avatar username={accountName} size={32} />
              <div>
                <div style={{ fontWeight: 600 }}>@{accountName}</div>
                <div style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                  {isRegistered ? "Registered witness" : "Not registered as a witness"}
                </div>
              </div>
            </div>

            {isRegistered && (
              <div
                className={`node-toggle ${isSigningEnabled ? "enabled" : "disabled"}`}
              >
                <div className="node-toggle-info">
                  <span className="node-toggle-dot" aria-hidden="true" />
                  <div>
                    <strong>
                      {isSigningEnabled ? "Witness node enabled" : "Witness node disabled"}
                    </strong>
                    <span>
                      {isSigningEnabled
                        ? "Your node is signing blocks with the configured key."
                        : "Block signing is off. Enter a signing key, then enable the node."}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isSigningEnabled}
                  aria-label={
                    isSigningEnabled ? "Disable witness node" : "Enable witness node"
                  }
                  className={`toggle-switch${isSigningEnabled ? " on" : ""}`}
                  onClick={() => handleToggleWitnessSigning(!isSigningEnabled)}
                  disabled={isSubmitLoading}
                >
                  <span className="toggle-knob" />
                </button>
              </div>
            )}

            {!isRegistered && (
              <div className="inline-alert warning" style={{ marginBottom: 16 }}>
                <AlertTriangle size={14} />
                <span>
                  @{accountName} is not currently a registered witness. Submitting this
                  form will register it on-chain.
                </span>
              </div>
            )}

            <form onSubmit={handleUpdateWitnessParams}>
              <div className="form-group">
                <label>Witness URL</label>
                <input
                  className="form-control form-control-no-icon"
                  placeholder="https://example.com/witness"
                  value={witnessUrl}
                  onChange={(e) => setWitnessUrl(e.target.value)}
                  required
                />
                <span className="field-hint">Must be a valid HTTPS URL.</span>
              </div>

              <div className="form-group">
                <label>Block Signing Public Key</label>
                <input
                  className="form-control form-control-no-icon"
                  placeholder={
                    isSigningEnabled ? "STM5kY1Vf…" : "Enter key to enable signing"
                  }
                  value={signingKey}
                  onChange={(e) => setSigningKey(e.target.value.trim())}
                  spellCheck={false}
                />
                <span className="field-hint">
                  The public key of the node's block signing key. Required to enable
                  signing. Never paste a WIF here.
                </span>
              </div>

              <div className="form-group">
                <label>Account Creation Fee ({assetSymbol("STEEM")})</label>
                <input
                  type="number"
                  min="0.001"
                  step="0.001"
                  inputMode="decimal"
                  className="form-control form-control-no-icon"
                  placeholder="3.000"
                  value={creationFee}
                  onChange={(e) => setCreationFee(e.target.value)}
                  required
                />
                <span className="field-hint">
                  Amount in {assetSymbol("STEEM")}. Must be greater than zero.
                </span>
              </div>

              <div className="form-group">
                <label>Max Block Size (Bytes)</label>
                <input
                  type="number"
                  min="128"
                  max="65536"
                  step="1"
                  className="form-control form-control-no-icon"
                  placeholder="e.g. 65536"
                  value={maxBlockSize}
                  onChange={(e) => setMaxBlockSize(e.target.value)}
                  required
                />
              </div>

              <div className="form-group">
                <label>{assetSymbol("SBD")} Interest Rate (APR %)</label>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  className="form-control form-control-no-icon"
                  placeholder="e.g. 0"
                  value={sbdInterest}
                  onChange={(e) => setSbdInterest(e.target.value)}
                  required
                />
                <span className="field-hint">
                  Sent to the chain as basis points (0–10000).
                </span>
              </div>

              <button
                type="submit"
                className="btn btn-secondary"
                style={{ width: "100%", marginTop: "10px" }}
                disabled={isSubmitLoading}
              >
                {isSubmitLoading
                  ? "Broadcasting…"
                  : isRegistered
                    ? "Review & Update Node Config"
                    : "Review & Register Witness"}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
