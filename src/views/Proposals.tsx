import React, { useEffect, useMemo, useState } from "react";
import {
  FileText,
  Search,
  ExternalLink,
  Calendar,
  CheckSquare,
  Square,
  RefreshCw,
  AlertTriangle,
  Clock,
  CheckCircle2,
  XCircle,
  List,
  Vote,
  Target,
  TrendingDown,
  BadgeCheck,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Client } from "../lib/steemClient";
import { BroadcastFn, ProposalInfo } from "../types";
import {
  fetchProposals,
  fetchVotedProposalIds,
  microVestsToSp,
  steemOps,
} from "../lib/steem";
import { formatDateShort } from "../lib/validation";
import { Avatar } from "../components/Avatar";

const STEEMPRO_URL = "https://www.steempro.com";

interface ProposalsProps {
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  vestingRatio: number | null;
}

type StatusFilter = "all" | "active" | "voted" | "ended";

type DerivedStatus = "active" | "upcoming" | "expired";

interface ProposalItem {
  proposal: ProposalInfo;
  status: DerivedStatus;
  voted: boolean;
  votes: number;
  isReturn: boolean;
  isThreshold: boolean;
  funded: boolean;
  ratio: number;
  fillPct: number;
  supportSp: number | null;
  gapSp: number | null;
}

function deriveStatus(proposal: ProposalInfo): DerivedStatus {
  const now = Date.now();
  const start = new Date(
    proposal.start_date.endsWith("Z")
      ? proposal.start_date
      : `${proposal.start_date}Z`,
  ).getTime();
  const end = new Date(
    proposal.end_date.endsWith("Z")
      ? proposal.end_date
      : `${proposal.end_date}Z`,
  ).getTime();

  if (Number.isFinite(start) && start > now) return "upcoming";
  if (Number.isFinite(end) && end < now) return "expired";
  return "active";
}

/** The return proposal is the DAO's budget cutoff marker. */
function isReturnProposal(proposal: ProposalInfo): boolean {
  return (
    proposal.receiver.toLowerCase() === "steem.dao" &&
    /return proposal/i.test(proposal.subject)
  );
}

function formatSp(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M SP`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K SP`;
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 0 })} SP`;
}

const StatusBadge: React.FC<{ status: DerivedStatus }> = ({ status }) => {
  const meta = {
    active: { label: "Active", tone: "success", Icon: CheckCircle2 },
    upcoming: { label: "Upcoming", tone: "info", Icon: Clock },
    expired: { label: "Ended", tone: "warning", Icon: XCircle },
  }[status];
  const Icon = meta.Icon;
  return (
    <span className={`badge badge-${meta.tone}`}>
      <Icon size={11} />
      {meta.label}
    </span>
  );
};

const FundingBadge: React.FC<{ item: ProposalItem }> = ({ item }) => {
  if (item.isThreshold) {
    return (
      <span className="badge badge-warning">
        <Target size={11} />
        Threshold
      </span>
    );
  }
  if (item.isReturn) {
    return (
      <span className="badge badge-info">
        <RefreshCw size={11} />
        Return
      </span>
    );
  }
  if (item.status === "active") {
    return item.funded ? (
      <span className="badge badge-success">
        <BadgeCheck size={11} />
        Funded
      </span>
    ) : (
      <span className="badge badge-muted">
        <TrendingDown size={11} />
        Not funded
      </span>
    );
  }
  return null;
};

export const Proposals: React.FC<ProposalsProps> = ({
  onBroadcast,
  client,
  accountName,
  vestingRatio,
}) => {
  const [proposals, setProposals] = useState<ProposalInfo[]>([]);
  const [votedIds, setVotedIds] = useState<Set<number>>(new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("active");
  const [isLoading, setIsLoading] = useState(false);
  const [isSubmitLoading, setIsSubmitLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const loadProposals = async () => {
    setIsLoading(true);
    setErrorMsg("");
    try {
      const [list, votes] = await Promise.all([
        fetchProposals(client),
        fetchVotedProposalIds(client, accountName),
      ]);
      setProposals(list);
      setVotedIds(votes);
      setLastUpdated(new Date());
    } catch (err) {
      setErrorMsg(
        `Failed to load proposals from this node: ${(err as Error).message}. Try switching to another node.`,
      );
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadProposals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, accountName]);

  const handleVoteProposal = async (proposal: ProposalInfo, approve: boolean) => {
    setErrorMsg("");
    setIsSubmitLoading(true);
    try {
      const sp = microVestsToSp(proposal.total_votes, vestingRatio);
      await onBroadcast(
        () =>
          steemOps.voteProposal(
            accountName,
            [proposal.proposal_id],
            approve,
          ),
        approve
          ? `Supported SPS proposal #${proposal.proposal_id}`
          : `Removed support from SPS proposal #${proposal.proposal_id}`,
        {
          role: "active",
          confirm: {
            title: approve
              ? "Approve this proposal?"
              : "Remove proposal support?",
            description:
              "Proposal votes use your Steem Power. Votes can be changed at any time.",
            details: [
              { label: "Voter", value: `@${accountName}` },
              { label: "Proposal", value: `#${proposal.proposal_id}`, mono: true },
              { label: "Subject", value: proposal.subject },
              { label: "Creator", value: `@${proposal.creator}` },
              { label: "Daily pay", value: proposal.daily_pay, mono: true },
              { label: "Current support", value: formatSp(sp) },
            ],
            danger: !approve,
            confirmLabel: approve ? "Support Proposal" : "Remove Support",
          },
        },
      );

      setVotedIds((prev) => {
        const next = new Set(prev);
        if (approve) next.add(proposal.proposal_id);
        else next.delete(proposal.proposal_id);
        return next;
      });
      await loadProposals();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSubmitLoading(false);
    }
  };

  /**
   * Enrich proposals with the current SPS funding cutoff. The highest-voted
   * live return proposal is the threshold: requests above it are funded.
   */
  const enriched = useMemo(() => {
    const base = proposals.map((proposal) => ({
      proposal,
      status: deriveStatus(proposal),
      voted: votedIds.has(proposal.proposal_id),
      votes: parseFloat(proposal.total_votes) || 0,
      isReturn: isReturnProposal(proposal),
    }));

    const active = base.filter((item) => item.status === "active");
    const returns = base.filter((item) => item.isReturn);
    const liveReturns = returns.filter((item) => item.status !== "expired");
    const threshold =
      [...(liveReturns.length > 0 ? liveReturns : returns)].sort(
        (a, b) => b.votes - a.votes,
      )[0] ?? null;

    const thresholdVotes = threshold?.votes ?? 0;
    const maxVotes = Math.max(
      thresholdVotes,
      ...active.map((item) => item.votes),
      1,
    );

    const items: ProposalItem[] = base.map((item) => {
      const isThreshold = threshold
        ? item.proposal.proposal_id === threshold.proposal.proposal_id
        : false;
      const funded =
        !item.isReturn &&
        item.status === "active" &&
        thresholdVotes > 0 &&
        item.votes >= thresholdVotes;
      const ratio = thresholdVotes > 0 ? (item.votes / thresholdVotes) * 100 : 0;
      const gapVotes = Math.max(0, thresholdVotes - item.votes);

      return {
        ...item,
        isThreshold,
        funded,
        ratio,
        fillPct: Math.min(100, (item.votes / maxVotes) * 100),
        supportSp: microVestsToSp(item.proposal.total_votes, vestingRatio),
        gapSp: microVestsToSp(String(gapVotes), vestingRatio),
      };
    });

    const activeRequests = items.filter(
      (item) => item.status === "active" && !item.isReturn,
    );

    return {
      items,
      threshold,
      thresholdVotes,
      thresholdPct: Math.min(100, (thresholdVotes / maxVotes) * 100),
      activeRequests,
      fundedCount: activeRequests.filter((item) => item.funded).length,
      belowCount: activeRequests.filter((item) => !item.funded).length,
    };
  }, [proposals, votedIds, vestingRatio]);

  const counts = useMemo(
    () => ({
      all: enriched.items.length,
      active: enriched.items.filter((item) => item.status === "active").length,
      voted: enriched.items.filter((item) => item.voted).length,
      ended: enriched.items.filter((item) => item.status === "expired").length,
    }),
    [enriched.items],
  );

  const filtered = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return enriched.items.filter(({ proposal, status, voted }) => {
      if (statusFilter === "active" && status !== "active") return false;
      if (statusFilter === "voted" && !voted) return false;
      if (statusFilter === "ended" && status !== "expired") return false;
      if (!query) return true;
      return (
        proposal.subject.toLowerCase().includes(query) ||
        proposal.creator.toLowerCase().includes(query) ||
        proposal.receiver.toLowerCase().includes(query) ||
        String(proposal.proposal_id).includes(query)
      );
    });
  }, [enriched.items, statusFilter, searchQuery]);

  const thresholdSp = enriched.threshold
    ? microVestsToSp(String(enriched.thresholdVotes), vestingRatio)
    : null;

  return (
    <div className="page-content">
      <div className="glass-card proposals-header-card">
        <div className="proposals-head-row">
          <div className="header-title-container">
            <h3 className="card-title proposals-title">
              <FileText size={18} />
              Steem Proposal System (SPS)
            </h3>
            <span className="header-subtitle">
              Stake-weighted funding. Proposals above the return-proposal
              threshold are paid from the SPS budget.
            </span>
          </div>
          <button
            type="button"
            className="theme-toggle"
            onClick={loadProposals}
            disabled={isLoading}
            title="Refresh proposals"
          >
            <RefreshCw
              size={15}
              style={{ animation: isLoading ? "spin 1s linear infinite" : "none" }}
            />
          </button>
        </div>

        <div className="proposals-summary">
          <div className="proposals-summary-item">
            <span className="proposals-summary-icon threshold">
              <Target size={14} />
            </span>
            <div className="proposals-summary-copy">
              <span className="proposals-summary-label">Funding threshold</span>
              <strong className="proposals-summary-value">
                {formatSp(thresholdSp)}
              </strong>
              <span className="proposals-summary-sub">
                {enriched.threshold
                  ? `Return proposal #${enriched.threshold.proposal.proposal_id}`
                  : "No return proposal found"}
              </span>
            </div>
          </div>

          <div className="proposals-summary-item">
            <span className="proposals-summary-icon funded">
              <BadgeCheck size={14} />
            </span>
            <div className="proposals-summary-copy">
              <span className="proposals-summary-label">Funded</span>
              <strong className="proposals-summary-value">
                {enriched.fundedCount}
              </strong>
              <span className="proposals-summary-sub">
                of {enriched.activeRequests.length} active requests
              </span>
            </div>
          </div>

          <div className="proposals-summary-item">
            <span className="proposals-summary-icon below">
              <TrendingDown size={14} />
            </span>
            <div className="proposals-summary-copy">
              <span className="proposals-summary-label">Below threshold</span>
              <strong className="proposals-summary-value">
                {enriched.belowCount}
              </strong>
              <span className="proposals-summary-sub">
                {enriched.belowCount === 0
                  ? "All active requests funded"
                  : "Need more support"}
              </span>
            </div>
          </div>
        </div>

        <div className="proposals-legend">
          <span>
            <i className="swatch funded" /> Funded
          </span>
          <span>
            <i className="swatch below" /> Below threshold
          </span>
          <span>
            <i className="marker" /> Funding cutoff
          </span>
          <span className="proposals-legend-note">
            Bars scale to the highest-voted proposal.
          </span>
        </div>

        <div className="proposals-toolbar">
          <div className="input-container proposals-search">
            <Search size={16} />
            <input
              className="form-control"
              placeholder="Search by subject, creator, receiver or proposal ID…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </div>

          <div className="tab-segmented tab-segmented--sub">
            {(
              [
                ["active", `Active (${counts.active})`, CheckCircle2],
                ["all", `All (${counts.all})`, List],
                ["voted", `My votes (${counts.voted})`, Vote],
                ["ended", `Ended (${counts.ended})`, XCircle],
              ] as [StatusFilter, string, LucideIcon][]
            ).map(([value, label, Icon]) => (
              <button
                key={value}
                type="button"
                className={`tab-segmented-btn ${statusFilter === value ? "active" : ""}`}
                onClick={() => setStatusFilter(value)}
              >
                <Icon size={15} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        </div>

        {lastUpdated && (
          <span className="proposals-synced">
            Last synced {lastUpdated.toLocaleTimeString()}
          </span>
        )}
      </div>

      {errorMsg && (
        <div className="inline-alert danger" style={{ marginBottom: 16 }}>
          <AlertTriangle size={14} />
          <span>{errorMsg}</span>
        </div>
      )}

      {isLoading ? (
        <div style={{ textAlign: "center", padding: "40px 0" }}>
          <span className="spinner spinner-primary"></span>
          <p style={{ marginTop: "8px", color: "var(--text-muted)" }}>
            Syncing proposals from the Steem network…
          </p>
        </div>
      ) : filtered.length === 0 ? (
        <div
          className="glass-card"
          style={{ textAlign: "center", padding: "40px 20px" }}
        >
          <p style={{ color: "var(--text-muted)", margin: 0 }}>
            {proposals.length === 0
              ? "No proposals were returned by this node. Try another node or refresh."
              : "No proposals match the current filter."}
          </p>
        </div>
      ) : (
        <div className="proposals-grid">
          {filtered.map((item) => {
            const { proposal, status, voted, funded, isThreshold, isReturn } =
              item;
            const canVote = status !== "expired";
            const fillTone = isThreshold
              ? "threshold"
              : isReturn
                ? "return"
                : funded
                  ? "funded"
                  : status === "active"
                    ? "unfunded"
                    : "muted";

            let note: string;
            if (!enriched.threshold) {
              note = "Funding threshold unavailable from this node.";
            } else if (isThreshold) {
              note = `Sets the funding cutoff at ${formatSp(thresholdSp)}.`;
            } else if (isReturn) {
              note = `Return proposal · ${Math.round(item.ratio)}% of the threshold.`;
            } else if (funded) {
              note = `Funded · ${Math.round(item.ratio)}% of the threshold.`;
            } else if (status === "expired") {
              note = `Ended · ${Math.round(item.ratio)}% of the threshold.`;
            } else if (status === "upcoming") {
              note = `Starts ${formatDateShort(proposal.start_date)} · ${Math.round(
                item.ratio,
              )}% of the threshold.`;
            } else {
              note = `Needs ${formatSp(item.gapSp)} more to reach the threshold.`;
            }

            return (
              <article
                key={proposal.proposal_id}
                className="glass-card proposal-card"
              >
                <div className="proposal-card-top">
                  <Avatar
                    username={proposal.creator}
                    size={36}
                    className="proposal-avatar"
                  />

                  <div className="proposal-heading">
                    <div className="proposal-badges">
                      <span className="badge badge-info proposal-id">
                        #{proposal.proposal_id}
                      </span>
                      <StatusBadge status={status} />
                      <FundingBadge item={item} />
                      {voted && (
                        <span className="badge badge-success">
                          <CheckSquare size={11} />
                          Voted
                        </span>
                      )}
                    </div>

                    <h4 className="proposal-subject" title={proposal.subject}>
                      {proposal.subject}
                    </h4>

                    <div className="proposal-byline">
                      <span>
                        by <strong>@{proposal.creator}</strong>
                      </span>
                      {proposal.receiver.toLowerCase() !==
                        proposal.creator.toLowerCase() && (
                        <span>
                          → <strong>@{proposal.receiver}</strong>
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    className={`btn btn-sm proposal-vote-btn ${
                      voted ? "btn-danger" : "btn-primary"
                    }`}
                    onClick={() => handleVoteProposal(proposal, !voted)}
                    disabled={isSubmitLoading || !canVote}
                    title={canVote ? undefined : "This proposal has ended."}
                  >
                    {voted ? (
                      <>
                        <CheckSquare size={14} />
                        Remove
                      </>
                    ) : (
                      <>
                        <Square size={14} />
                        Support
                      </>
                    )}
                  </button>
                </div>

                <div className="proposal-metrics">
                  <div className="proposal-metric">
                    <span>Daily pay</span>
                    <strong className="proposal-daily-pay">
                      {proposal.daily_pay}
                    </strong>
                  </div>
                  <div className="proposal-metric">
                    <span>Support</span>
                    <strong>{formatSp(item.supportSp)}</strong>
                  </div>
                  <div className="proposal-metric">
                    <span>Threshold</span>
                    <strong>{formatSp(thresholdSp)}</strong>
                  </div>
                </div>

                <div className="proposal-funding">
                  <div className="proposal-funding-head">
                    <span>Funding progress</span>
                    <span>
                      {enriched.threshold
                        ? `${Math.round(item.ratio)}% of threshold`
                        : "Threshold unavailable"}
                    </span>
                  </div>

                  <div
                    className="proposal-progress"
                    title={
                      enriched.threshold
                        ? `Funding threshold: ${formatSp(thresholdSp)}`
                        : "Funding threshold unavailable"
                    }
                  >
                    <div
                      className={`proposal-progress-fill ${fillTone}`}
                      style={{ width: `${item.fillPct}%` }}
                    />
                    {enriched.threshold && (
                      <div
                        className="proposal-progress-threshold"
                        style={{ left: `${enriched.thresholdPct}%` }}
                      />
                    )}
                  </div>

                  <span className="proposal-funding-note">{note}</span>
                </div>

                <div className="proposal-footer">
                  <span className="proposal-dates">
                    <Calendar size={12} />
                    {formatDateShort(proposal.start_date)} →{" "}
                    {formatDateShort(proposal.end_date)}
                  </span>
                  <a
                    className="proposal-link"
                    href={`${STEEMPRO_URL}/@${proposal.creator}/${proposal.permlink}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View on SteemPro
                    <ExternalLink size={11} />
                  </a>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
