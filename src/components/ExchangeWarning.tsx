import React, { useMemo } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  Check,
  ShieldAlert,
  TriangleAlert,
} from "lucide-react";
import { checkExchangeAccount } from "../lib/exchanges";

interface ExchangeWarningProps {
  recipient: string;
  memo: string;
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  /** Asset symbol shown in the copy, e.g. STEEM or SBD. */
  asset?: string;
  /** Jump to the memo field when the memo is missing. */
  onFocusMemo?: () => void;
}

/**
 * High-visibility guard for exchange deposits.
 *
 * Shared exchange accounts credit deposits by memo/tag, so a missing memo can
 * permanently lose funds. The same panel flags lookalike account names that
 * are close to a verified exchange account but are not on the list.
 */
export const ExchangeWarning: React.FC<ExchangeWarningProps> = ({
  recipient,
  memo,
  acknowledged,
  onAcknowledge,
  asset = "tokens",
  onFocusMemo,
}) => {
  const check = useMemo(() => checkExchangeAccount(recipient), [recipient]);
  const memoMissing = !memo.trim();

  if (!check.verified && !check.reason) return null;

  if (check.verified) {
    const critical = memoMissing;
    return (
      <div
        className={`exchange-warning ${critical ? "critical" : "safe"}`}
        role="alert"
      >
        <div className="exchange-warning-head">
          <span className="exchange-warning-icon">
            {critical ? <ShieldAlert size={18} /> : <BadgeCheck size={18} />}
          </span>
          <div className="exchange-warning-copy">
            <strong>
              {critical
                ? "Memo required for this exchange deposit"
                : "Verified exchange deposit account"}
            </strong>
            <p>
              <span className="exchange-warning-account">@{recipient}</span> is a
              verified exchange deposit account. Exchanges credit deposits by the
              memo/tag — if the memo is missing or wrong, your {asset} may be
              permanently lost.
            </p>
          </div>
          <span className="exchange-warning-tag">
            <BadgeCheck size={11} /> Verified exchange
          </span>
        </div>

        <ul className="exchange-warning-list">
          <li>
            <Check size={12} />
            Copy the memo/tag exactly from the exchange&apos;s deposit page.
          </li>
          <li>
            <Check size={12} />
            Confirm this exact account name matches the exchange&apos;s official
            deposit address.
          </li>
          <li>
            <Check size={12} />
            Never reuse a memo from another exchange or another user.
          </li>
        </ul>

        {critical && onFocusMemo && (
          <button
            type="button"
            className="exchange-warning-jump"
            onClick={onFocusMemo}
          >
            Add the memo now →
          </button>
        )}

        {critical ? (
          <label className="exchange-warning-ack">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => onAcknowledge(event.target.checked)}
            />
            <span>
              I understand this deposit may not be credited without a memo. I
              verified that this exchange does not require one.
            </span>
          </label>
        ) : (
          <div className="exchange-warning-ok">
            <Check size={13} />
            Memo added. Double-check it matches the exchange&apos;s deposit
            instructions before sending.
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="exchange-warning lookalike" role="alert">
      <div className="exchange-warning-head">
        <span className="exchange-warning-icon">
          <TriangleAlert size={18} />
        </span>
        <div className="exchange-warning-copy">
          <strong>Not a verified exchange account</strong>
          <p>
            <span className="exchange-warning-account">@{recipient}</span>
            {check.closest ? (
              <>
                {" "}
                looks like{" "}
                <span className="exchange-warning-account">
                  @{check.closest}
                </span>
                , but it is not on the verified exchange list.
              </>
            ) : (
              <> uses an exchange brand name but is not a verified deposit account.</>
            )}{" "}
            Scammers register lookalike names to steal deposits.
          </p>
        </div>
        <span className="exchange-warning-tag danger">
          <AlertTriangle size={11} /> Lookalike risk
        </span>
      </div>

      <ul className="exchange-warning-list">
        <li>
          <Check size={12} />
          Open the exchange&apos;s official deposit page and copy the account
          name from there.
        </li>
        <li>
          <Check size={12} />
          Check every character — a single swapped letter sends funds to a
          stranger.
        </li>
        <li>
          <Check size={12} />
          Do not trust account names sent in chat, email or social media.
        </li>
      </ul>

      <label className="exchange-warning-ack">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        <span>
          I verified this exact account name on the exchange&apos;s official
          deposit page.
        </span>
      </label>
    </div>
  );
};

/** True when the transfer must be blocked until the user acknowledges. */
export function exchangeNeedsAcknowledgement(
  recipient: string,
  memo: string,
  acknowledged: boolean,
): boolean {
  const check = checkExchangeAccount(recipient);
  if (check.verified && !memo.trim()) return !acknowledged;
  if (!check.verified && check.reason) return !acknowledged;
  return false;
}
