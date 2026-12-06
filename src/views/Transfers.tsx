import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Send,
  ArrowDownCircle,
  ArrowUpCircle,
  HelpCircle,
  Lock,
  Unlock,
  RefreshCw,
  XCircle,
  AlertTriangle,
  Clock,
  Wallet,
  ShieldCheck,
  BookUser,
  Pencil,
  Trash2,
  Plus,
} from "lucide-react";
import { Client } from "../lib/steemClient";
import {
  AccountData,
  BroadcastFn,
  SavingsWithdrawal,
} from "../types";
import {
  fetchAccount,
  fetchSavingsWithdrawals,
  steemOps,
} from "../lib/steem";
import {
  assertAccountName,
  assertMemo,
  formatAssetAmount,
  parseChainAmount,
} from "../lib/validation";
import { vault } from "../lib/vault";
import { PrivateAmount } from "../components/PrivateAmount";
import { ExchangeWarning, exchangeNeedsAcknowledgement } from "../components/ExchangeWarning";
import { checkExchangeAccount } from "../lib/exchanges";
import {
  AddressBookEntry,
  loadAddressBook,
  removeAddressBookEntry,
  upsertAddressBookEntry,
} from "../lib/addressBook";
import { TokenPrices, formatPriceAge, usdToDisplay } from "../lib/prices";
import { assetSymbol } from "../lib/network";
import { CurrencyCode, NumberFormat } from "../utils/preferences";
import {
  formatFiat,
  formatFiatPrice,
  formatNumber,
} from "../utils/format";

interface TransfersProps {
  accountData: AccountData | null;
  onBroadcast: BroadcastFn;
  client: Client;
  accountName: string;
  numberFormat: NumberFormat;
  currency: CurrencyCode;
  prices: TokenPrices | null;
}

/**
 * Generate a unique 32-bit savings withdrawal request ID. The chain requires
 * the ID to be unique among the account's pending withdrawals.
 */
function generateRequestId(existing: readonly number[] = []): number {
  const used = new Set(existing);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const value =
      typeof globalThis.crypto?.getRandomValues === "function"
        ? globalThis.crypto.getRandomValues(new Uint32Array(1))[0]
        : Math.floor(Math.random() * 0xffffffff);
    const id = value === 0 ? 1 : value;
    if (!used.has(id)) return id;
  }
  const fallback = existing.length > 0 ? Math.max(...existing) + 1 : 1;
  return fallback > 0xffffffff ? 1 : fallback;
}

export const Transfers: React.FC<TransfersProps> = ({
  accountData,
  onBroadcast,
  client,
  accountName,
  numberFormat,
  currency,
  prices,
}) => {
  const [subTab, setSubTab] = useState<"send" | "savings" | "book">("send");

  const [transferAsset, setTransferAsset] = useState<"STEEM" | "SBD">("STEEM");
  const [transferTo, setTransferTo] = useState("");
  const [transferAmount, setTransferAmount] = useState("");
  const [transferMemo, setTransferMemo] = useState("");
  const [encryptMemo, setEncryptMemo] = useState(false);
  const [exchangeAck, setExchangeAck] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const memoRef = useRef<HTMLInputElement>(null);

  const [saveToBook, setSaveToBook] = useState(false);
  const [saveTitle, setSaveTitle] = useState("");
  const [bookEntries, setBookEntries] = useState<AddressBookEntry[]>(() =>
    loadAddressBook(accountName),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [bookTitle, setBookTitle] = useState("");
  const [bookAddress, setBookAddress] = useState("");
  const [bookMemo, setBookMemo] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [savingsMode, setSavingsMode] = useState<"deposit" | "withdraw">("deposit");
  const [savingsAsset, setSavingsAsset] = useState<"STEEM" | "SBD">("STEEM");
  const [savingsTo, setSavingsTo] = useState("");
  const [savingsAmount, setSavingsAmount] = useState("");
  const [savingsMemo, setSavingsMemo] = useState("");
  const [withdrawId, setWithdrawId] = useState(() => String(generateRequestId()));
  const [isSavingsLoading, setIsSavingsLoading] = useState(false);

  const [withdrawals, setWithdrawals] = useState<SavingsWithdrawal[]>([]);
  const [isLoadingWithdrawals, setIsLoadingWithdrawals] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const hasMemoKey = vault.hasKey(accountName, "memo");

  // Changing the recipient invalidates a previous exchange acknowledgment.
  useEffect(() => {
    setExchangeAck(false);
  }, [transferTo]);

  // The address book is scoped to the signed-in account.
  useEffect(() => {
    setBookEntries(loadAddressBook(accountName));
    setEditingId(null);
    setBookTitle("");
    setBookAddress("");
    setBookMemo("");
    setConfirmDeleteId(null);
  }, [accountName]);

  const loadWithdrawals = async () => {
    setIsLoadingWithdrawals(true);
    try {
      const list = await fetchSavingsWithdrawals(client, accountName);
      setWithdrawals(list);
      setWithdrawId(
        String(generateRequestId(list.map((item) => item.request_id))),
      );
    } catch (err) {
      setWithdrawals([]);
      setErrorMsg(
        `Failed to load savings withdrawals: ${(err as Error).message}. Try refreshing or switching nodes.`,
      );
    } finally {
      setIsLoadingWithdrawals(false);
    }
  };

  useEffect(() => {
    if (subTab === "savings") loadWithdrawals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab, client, accountName]);

  const handleSavingsModeChange = (mode: "deposit" | "withdraw") => {
    setSavingsMode(mode);
    if (mode === "withdraw") {
      setWithdrawId(
        String(
          generateRequestId(withdrawals.map((item) => item.request_id)),
        ),
      );
    }
  };

  const liquidBalance =
    transferAsset === "STEEM"
      ? parseChainAmount(accountData?.balance)
      : parseChainAmount(accountData?.sbd_balance);

  const savingsBalance =
    savingsAsset === "STEEM"
      ? parseChainAmount(accountData?.savings_balance)
      : parseChainAmount(accountData?.savings_sbd_balance);

  const exchangeCheck = checkExchangeAccount(transferTo);
  const bookAddressCheck = checkExchangeAccount(bookAddress);
  const bookChecks = useMemo(
    () =>
      bookEntries.map((entry) => ({
        entry,
        check: checkExchangeAccount(entry.address),
      })),
    [bookEntries],
  );
  const exchangeBlocked = exchangeNeedsAcknowledgement(
    transferTo,
    transferMemo,
    exchangeAck,
  );

  // Exchanges credit deposits by the plain memo/tag. Encrypting the memo makes
  // it unreadable to the exchange, so it must be impossible for a verified
  // exchange recipient (including when the recipient changes mid-form).
  useEffect(() => {
    if (exchangeCheck.verified) setEncryptMemo(false);
  }, [exchangeCheck.verified]);

  const resetBookForm = () => {
    setEditingId(null);
    setBookTitle("");
    setBookAddress("");
    setBookMemo("");
  };

  const handleBookSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setErrorMsg("");
    try {
      const address = assertAccountName(bookAddress, "Address book account");
      const title = bookTitle.trim();
      if (!title) {
        throw new Error("Give this address a title, e.g. “Binance deposit”.");
      }
      setBookEntries(
        upsertAddressBookEntry(
          accountName,
          { title, address, memo: bookMemo },
          editingId ?? undefined,
        ),
      );
      resetBookForm();
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  const handleEditEntry = (entry: AddressBookEntry) => {
    setEditingId(entry.id);
    setBookTitle(entry.title);
    setBookAddress(entry.address);
    setBookMemo(entry.memo);
    setConfirmDeleteId(null);
  };

  const handleDeleteEntry = (id: string) => {
    setBookEntries(removeAddressBookEntry(accountName, id));
    setConfirmDeleteId(null);
    if (editingId === id) resetBookForm();
  };

  const handleUseEntry = (entry: AddressBookEntry) => {
    setTransferTo(entry.address);
    setTransferMemo(entry.memo);
    setSaveToBook(false);
    setSubTab("send");
  };

  const handlePickEntry = (id: string) => {
    const entry = bookEntries.find((item) => item.id === id);
    if (entry) handleUseEntry(entry);
  };

  const displayUsd = (amount: number, usdPrice: number | null) => {
    if (usdPrice === null || !Number.isFinite(usdPrice)) return "—";
    const value = usdToDisplay(amount * usdPrice, currency, prices);
    return formatFiat(value, currency, numberFormat);
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsSending(true);

    try {
      const to = assertAccountName(transferTo, "Recipient");
      if (to === accountName) {
        throw new Error("You cannot send tokens to the same account.");
      }
      if (exchangeNeedsAcknowledgement(to, transferMemo, exchangeAck)) {
        throw new Error(
          "Acknowledge the exchange deposit warning before sending.",
        );
      }
      assertMemo(transferMemo);
      if (encryptMemo && checkExchangeAccount(to).verified) {
        throw new Error(
          "Memo encryption cannot be used for exchange deposits. Exchanges need the plain memo/tag to credit your deposit.",
        );
      }

      const recipient = await fetchAccount(client, to);
      if (!recipient) {
        throw new Error(`Recipient @${to} does not exist on the Steem network.`);
      }

      const formattedAmount = formatAssetAmount(transferAmount, transferAsset, {
        max: liquidBalance,
        label: "Transfer amount",
      });

      let memo = transferMemo;
      let memoEncrypted = false;
      if (encryptMemo) {
        if (!transferMemo.trim()) {
          throw new Error("Enter a memo before enabling encryption.");
        }
        if (!hasMemoKey) {
          throw new Error(
            "A memo private key is required to encrypt memos. Re-import this account with its memo key.",
          );
        }
        if (!recipient.memo_key) {
          throw new Error(`@${to} has no memo public key configured.`);
        }
        memo = await vault.encryptMemo(
          accountName,
          recipient.memo_key,
          transferMemo.startsWith("#") ? transferMemo : `#${transferMemo}`,
        );
        memoEncrypted = true;
        if (memo.length > 2048) {
          throw new Error("Encrypted memo is too long for the chain.");
        }
      }

      await onBroadcast(
        () => steemOps.transfer(accountName, to, formattedAmount, memo),
        `Sent ${formattedAmount} to @${to}`,
        {
          role: "active",
          confirm: {
            title: "Confirm token transfer",
            description:
              "Blockchain transfers are irreversible. Verify every field before signing.",
            details: [
              { label: "From", value: `@${accountName}` },
              { label: "To", value: `@${to}` },
              { label: "Amount", value: formattedAmount, mono: true },
              { label: "Memo", value: memoEncrypted ? "🔒 Encrypted memo" : memo || "—" },
              ...(exchangeCheck.reason
                ? [
                    {
                      label: "Recipient type",
                      value: exchangeCheck.verified
                        ? "Verified exchange deposit — memo/tag must be exact"
                        : "⚠ Unverified exchange lookalike",
                      danger: true,
                    },
                  ]
                : []),
              { label: "Network", value: "Steem mainnet" },
            ],
            confirmLabel: "Sign & Send",
          },
        },
      );

      if (saveToBook) {
        setBookEntries(
          upsertAddressBookEntry(accountName, {
            title: saveTitle.trim() || to,
            address: to,
            memo: transferMemo,
          }),
        );
        setSaveToBook(false);
        setSaveTitle("");
      }

      setTransferTo("");
      setTransferAmount("");
      setTransferMemo("");
      setEncryptMemo(false);
      setExchangeAck(false);
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSending(false);
    }
  };

  const handleSavingsOperation = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    setIsSavingsLoading(true);

    try {
      const targetTo = assertAccountName(
        savingsTo.trim() || accountName,
        "Savings recipient",
      );
      assertMemo(savingsMemo);

      const formattedAmount = formatAssetAmount(savingsAmount, savingsAsset, {
        max: savingsMode === "deposit" ? liquidBalance : savingsBalance,
        label: savingsMode === "deposit" ? "Deposit amount" : "Withdrawal amount",
      });

      const requestId =
        savingsMode === "deposit" ? 0 : Number.parseInt(withdrawId, 10);
      if (
        savingsMode === "withdraw" &&
        (!Number.isInteger(requestId) ||
          requestId < 1 ||
          requestId > 0xffffffff)
      ) {
        throw new Error(
          "Withdrawal request ID must be a positive 32-bit integer.",
        );
      }

      await onBroadcast(
        () =>
          steemOps.savingsOperation(
            savingsMode,
            accountName,
            targetTo,
            formattedAmount,
            savingsMemo,
            requestId,
          ),
        savingsMode === "deposit"
          ? `Deposited ${formattedAmount} into @${targetTo}'s savings`
          : `Requested savings withdrawal #${requestId} of ${formattedAmount} to @${targetTo}`,
        {
          role: "active",
          confirm: {
            title: savingsMode === "deposit" ? "Confirm savings deposit" : "Confirm savings withdrawal",
            description:
              savingsMode === "deposit"
                ? "Savings deposits are held on-chain and can be withdrawn with a 3-day delay."
                : "Savings withdrawals take 3 days to complete on-chain. You can cancel the request before it completes.",
            details: [
              { label: "Account", value: `@${accountName}` },
              { label: "Direction", value: savingsMode === "deposit" ? "Deposit → Savings" : "Withdraw ← Savings" },
              { label: "Recipient", value: `@${targetTo}` },
              { label: "Amount", value: formattedAmount, mono: true },
              ...(savingsMode === "withdraw"
                ? [{ label: "Request ID", value: String(requestId), mono: true }]
                : []),
              { label: "Memo", value: savingsMemo || "—" },
            ],
            confirmLabel: savingsMode === "deposit" ? "Deposit" : "Request Withdrawal",
          },
        },
      );

      setSavingsTo("");
      setSavingsAmount("");
      setSavingsMemo("");
      await loadWithdrawals();
    } catch (err) {
      setErrorMsg((err as Error).message);
    } finally {
      setIsSavingsLoading(false);
    }
  };

  const handleCancelWithdrawal = async (withdrawal: SavingsWithdrawal) => {
    setErrorMsg("");
    try {
      await onBroadcast(
        () =>
          steemOps.cancelSavingsWithdrawal(
            accountName,
            withdrawal.request_id,
          ),
        `Cancelled savings withdrawal #${withdrawal.request_id}`,
        {
          role: "active",
          confirm: {
            title: "Cancel savings withdrawal?",
            description:
              "The funds will remain in your savings account and will not be returned to your liquid balance.",
            details: [
              { label: "Request ID", value: String(withdrawal.request_id), mono: true },
              { label: "Amount", value: withdrawal.amount, mono: true },
              { label: "Recipient", value: `@${withdrawal.to}` },
            ],
            danger: true,
            confirmLabel: "Cancel Withdrawal",
          },
        },
      );
      await loadWithdrawals();
    } catch (err) {
      setErrorMsg((err as Error).message);
    }
  };

  return (
    <div className="page-body">
      <div className="tab-segmented tab-segmented--main tab-segmented--transfers">
        <button
          className={`tab-segmented-btn ${subTab === "send" ? "active" : ""}`}
          onClick={() => setSubTab("send")}
        >
          <Send size={15} aria-hidden="true" />
          Send Tokens
        </button>
        <button
          className={`tab-segmented-btn ${subTab === "savings" ? "active" : ""}`}
          onClick={() => setSubTab("savings")}
        >
          <Lock size={15} aria-hidden="true" />
          Savings Vault
        </button>
        <button
          className={`tab-segmented-btn ${subTab === "book" ? "active" : ""}`}
          onClick={() => {
            setSubTab("book");
            setConfirmDeleteId(null);
          }}
        >
          <BookUser size={15} aria-hidden="true" />
          Address Book
        </button>
      </div>

      <div className="page-grid page-grid-main-side-wide">
        <div className="compact-form-container">
        {errorMsg && (
          <div className="inline-alert danger" style={{ marginBottom: 16 }}>
            <AlertTriangle size={14} />
            <span>{errorMsg}</span>
          </div>
        )}

        {subTab === "send" && (
          <div className="glass-card">
            <h3 className="card-title">
              <Send size={18} />
              Send Liquid Tokens
            </h3>
            <form onSubmit={handleTransfer} className="form-grid">
              <div className="form-group">
                <label>Token Asset</label>
                <select
                  className="select-control"
                  value={transferAsset}
                  onChange={(e) => setTransferAsset(e.target.value as "STEEM" | "SBD")}
                >
                  <option value="STEEM">{assetSymbol("STEEM")} (Liquid Utility Token)</option>
                  <option value="SBD">Steem Dollars ({assetSymbol("SBD")} pegged @ $1)</option>
                </select>
              </div>

              <div className="form-group">
                <label>Recipient Account</label>
                <div className="input-container">
                  <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                  <input
                    className="form-control"
                    placeholder="e.g. alice"
                    value={transferTo}
                    onChange={(e) => setTransferTo(e.target.value.toLowerCase().trim())}
                    required
                  />
                </div>
                <select
                  className="select-control"
                  style={{ marginTop: 8 }}
                  value=""
                  onChange={(e) => handlePickEntry(e.target.value)}
                  disabled={bookEntries.length === 0}
                  aria-label="Pick a recipient from the address book"
                >
                  <option value="">
                    {bookEntries.length
                      ? "Pick from address book…"
                      : "Address book is empty"}
                  </option>
                  {bookChecks.map(({ entry, check: saved }) => {
                    const suffix = saved.verified
                      ? " · exchange"
                      : saved.reason
                        ? " · ⚠ lookalike"
                        : "";
                    return (
                      <option key={entry.id} value={entry.id}>
                        {entry.title} · @{entry.address}
                        {suffix}
                      </option>
                    );
                  })}
                </select>
              </div>

              <div className="form-group form-span-2">
                <ExchangeWarning
                  recipient={transferTo}
                  memo={transferMemo}
                  acknowledged={exchangeAck}
                  onAcknowledge={setExchangeAck}
                  asset={transferAsset}
                  onFocusMemo={() => memoRef.current?.focus()}
                />
              </div>

              <div className="form-group">
                <label>Amount to Send</label>
                <div className="input-container">
                  <span
                    className="balance-amount"
                    style={{ position: "absolute", right: "16px", color: "var(--text-muted)", fontSize: "0.82rem" }}
                  >
                    Bal:{" "}
                    <PrivateAmount>
                      {formatNumber(liquidBalance, numberFormat, 3)}
                    </PrivateAmount>{" "}
                    {transferAsset}
                  </span>
                  <input
                    type="number"
                    step="0.001"
                    min="0.001"
                    className="form-control form-control-no-icon"
                    placeholder="e.g. 10.000"
                    value={transferAmount}
                    onChange={(e) => setTransferAmount(e.target.value)}
                    required
                  />
                </div>
                <button
                  type="button"
                  className="btn-link"
                  style={{ marginTop: 6 }}
                  onClick={() => setTransferAmount(liquidBalance.toFixed(3))}
                >
                  Use maximum available
                </button>
              </div>

              <div className="form-group form-span-2">
                <label>Memo (Optional)</label>
                <input
                  ref={memoRef}
                  className="form-control form-control-no-icon"
                  placeholder="e.g. payment for services"
                  value={transferMemo}
                  onChange={(e) => setTransferMemo(e.target.value)}
                  maxLength={2048}
                />
                <div
                  className={`switch-group ${encryptMemo ? "checked" : ""} ${
                    exchangeCheck.verified ? "disabled" : ""
                  }`}
                  style={{ marginTop: 10 }}
                  onClick={() => {
                    if (exchangeCheck.verified) return;
                    setEncryptMemo(!encryptMemo);
                  }}
                  role="switch"
                  aria-checked={encryptMemo && !exchangeCheck.verified}
                  aria-disabled={exchangeCheck.verified}
                >
                  <div className="switch-track">
                    <span className="switch-thumb"></span>
                  </div>
                  <span style={{ fontSize: "0.82rem", color: "var(--text-secondary)" }}>
                    {encryptMemo ? <Lock size={12} style={{ marginRight: 4 }} /> : <Unlock size={12} style={{ marginRight: 4 }} />}
                    Encrypt memo with recipient's memo key
                  </span>
                </div>
                {exchangeCheck.verified && (
                  <span className="field-hint warning">
                    Memo encryption is disabled for exchange deposits — the
                    exchange must read the plain memo/tag.
                  </span>
                )}
                {encryptMemo && !hasMemoKey && (
                  <span className="field-hint warning">
                    No memo private key loaded. Re-import this account with its memo key.
                  </span>
                )}
              </div>

              <div className="form-group form-span-2">
                <label className="save-address-toggle">
                  <input
                    type="checkbox"
                    checked={saveToBook}
                    onChange={(e) => setSaveToBook(e.target.checked)}
                  />
                  <span>Save this recipient to my address book</span>
                </label>
                {saveToBook && (
                  <input
                    className="form-control form-control-no-icon"
                    style={{ marginTop: 8 }}
                    placeholder="Title, e.g. Binance deposit"
                    value={saveTitle}
                    onChange={(e) => setSaveTitle(e.target.value)}
                    maxLength={60}
                    aria-label="Address book title"
                  />
                )}
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: "100%", marginTop: "10px" }}
                disabled={isSending || !accountData || exchangeBlocked}
              >
                {isSending
                  ? "Broadcasting…"
                  : exchangeBlocked
                    ? "Acknowledge exchange warning to continue"
                    : "Review & Send"}
              </button>
            </form>
          </div>
        )}

        {subTab === "savings" && (
          <div className="glass-card">
            <div className="button-row" style={{ marginBottom: "24px", marginTop: "-10px" }}>
              <button
                type="button"
                className={`btn btn-sm ${savingsMode === "deposit" ? "btn-primary" : "btn-secondary"}`}
                style={{ flex: 1 }}
                onClick={() => handleSavingsModeChange("deposit")}
              >
                <ArrowDownCircle size={14} style={{ marginRight: "6px" }} />
                Deposit
              </button>
              <button
                type="button"
                className={`btn btn-sm ${savingsMode === "withdraw" ? "btn-primary" : "btn-secondary"}`}
                style={{ flex: 1 }}
                onClick={() => handleSavingsModeChange("withdraw")}
              >
                <ArrowUpCircle size={14} style={{ marginRight: "6px" }} />
                Withdraw
              </button>
            </div>

            <form onSubmit={handleSavingsOperation} className="form-grid">
              <div className="form-group">
                <label>Token Asset</label>
                <select
                  className="select-control"
                  value={savingsAsset}
                  onChange={(e) => setSavingsAsset(e.target.value as "STEEM" | "SBD")}
                >
                  <option value="STEEM">{assetSymbol("STEEM")}</option>
                  <option value="SBD">Steem Dollars ({assetSymbol("SBD")})</option>
                </select>
              </div>

              {savingsMode === "withdraw" && (
                <div className="form-group">
                  <label>Withdraw Request ID</label>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <input
                      type="text"
                      className="form-control form-control-no-icon"
                      value={withdrawId}
                      readOnly
                      aria-label="Generated withdraw request ID"
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() =>
                        setWithdrawId(
                          String(
                            generateRequestId(
                              withdrawals.map((item) => item.request_id),
                            ),
                          ),
                        )
                      }
                      aria-label="Generate new request ID"
                      title="Generate a new request ID"
                      style={{ whiteSpace: "nowrap" }}
                    >
                      <RefreshCw size={14} style={{ marginRight: "6px" }} />
                      New
                    </button>
                  </div>
                  <span className="field-hint">
                    Generated automatically and checked against pending
                    withdrawals. Keep this ID if you need to cancel the request.
                  </span>
                </div>
              )}

              <div className="form-group">
                <label>{savingsMode === "deposit" ? "Deposit To (blank = self)" : "Withdraw To"}</label>
                <div className="input-container">
                  <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                  <input
                    className="form-control"
                    placeholder={savingsMode === "deposit" ? accountName : "e.g. bob"}
                    value={savingsTo}
                    onChange={(e) => setSavingsTo(e.target.value.toLowerCase().trim())}
                  />
                </div>
              </div>

              <div className="form-group">
                <label>Amount</label>
                <div className="input-container">
                  <span
                    className="balance-amount"
                    style={{ position: "absolute", right: "16px", color: "var(--text-muted)", fontSize: "0.82rem" }}
                  >
                    Savings Bal:{" "}
                    <PrivateAmount>
                      {formatNumber(savingsBalance, numberFormat, 3)}
                    </PrivateAmount>{" "}
                    {savingsAsset}
                  </span>
                  <input
                    type="number"
                    step="0.001"
                    min="0.001"
                    className="form-control form-control-no-icon"
                    placeholder="e.g. 25.000"
                    value={savingsAmount}
                    onChange={(e) => setSavingsAmount(e.target.value)}
                    required
                  />
                </div>
                <button
                  type="button"
                  className="btn-link"
                  style={{ marginTop: 6 }}
                  onClick={() =>
                    setSavingsAmount(
                      (savingsMode === "deposit" ? liquidBalance : savingsBalance).toFixed(3),
                    )
                  }
                >
                  Use maximum available
                </button>
              </div>

              <div className="form-group form-span-2">
                <label>Savings Memo (Optional)</label>
                <input
                  className="form-control form-control-no-icon"
                  placeholder="e.g. personal vault deposit"
                  value={savingsMemo}
                  onChange={(e) => setSavingsMemo(e.target.value)}
                  maxLength={2048}
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                style={{
                  width: "100%",
                  marginTop: "10px",
                  backgroundColor: savingsMode === "withdraw" ? "var(--warning)" : "var(--primary)",
                  boxShadow:
                    savingsMode === "withdraw"
                      ? "0 4px 12px var(--warning-bg)"
                      : "0 4px 12px var(--primary-glow)",
                }}
                disabled={isSavingsLoading || !accountData}
              >
                {isSavingsLoading
                  ? "Broadcasting…"
                  : savingsMode === "deposit"
                    ? "Review & Deposit"
                    : "Review & Request Withdrawal"}
              </button>
            </form>

            <div className="badge badge-info" style={{ marginTop: "20px", width: "100%", gap: "6px", fontSize: "0.78rem" }}>
              <HelpCircle size={14} />
              Savings withdrawals take 3 days to unlock on-chain.
            </div>

            <div style={{ marginTop: 24, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <h4 style={{ fontSize: "0.9rem", margin: 0, display: "flex", alignItems: "center", gap: 6 }}>
                  <Clock size={15} /> Pending Withdrawals
                </h4>
                <button
                  type="button"
                  className="theme-toggle"
                  onClick={loadWithdrawals}
                  disabled={isLoadingWithdrawals}
                  title="Refresh withdrawals"
                >
                  <RefreshCw size={14} style={{ animation: isLoadingWithdrawals ? "spin 1s linear infinite" : "none" }} />
                </button>
              </div>

              {withdrawals.length === 0 ? (
                <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                  No pending savings withdrawals.
                </p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {withdrawals.map((withdrawal) => (
                    <div key={`${withdrawal.request_id}-${withdrawal.id}`} className="withdrawal-row">
                      <div>
                        <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>
                          #{withdrawal.request_id} · {withdrawal.amount}
                        </div>
                        <div style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>
                          To @{withdrawal.to} · completes {withdrawal.complete}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        style={{ borderColor: "var(--error)", color: "var(--error)" }}
                        onClick={() => handleCancelWithdrawal(withdrawal)}
                      >
                        <XCircle size={13} style={{ marginRight: 4 }} />
                        Cancel
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {subTab === "book" && (
          <div className="glass-card">
            <h3 className="card-title">
              <BookUser size={18} />
              Address Book
            </h3>
            <p className="field-hint" style={{ marginTop: -4, marginBottom: 16 }}>
              Save recipients with a title and memo. Exchange entries are flagged
              automatically and use the same deposit warnings as a manual
              transfer.
            </p>

            <form onSubmit={handleBookSubmit} className="form-grid">
              <div className="form-group">
                <label>Title</label>
                <input
                  className="form-control form-control-no-icon"
                  placeholder="e.g. Binance deposit"
                  value={bookTitle}
                  onChange={(e) => setBookTitle(e.target.value)}
                  maxLength={60}
                  required
                />
              </div>

              <div className="form-group">
                <label>Steem Account</label>
                <div className="input-container">
                  <span style={{ position: "absolute", left: "14px", color: "var(--text-muted)" }}>@</span>
                  <input
                    className="form-control"
                    placeholder="e.g. deepcrypto8"
                    value={bookAddress}
                    onChange={(e) => setBookAddress(e.target.value.toLowerCase().trim())}
                    required
                  />
                </div>
              </div>

              <div className="form-group form-span-2">
                <label>Memo (Optional)</label>
                <input
                  className="form-control form-control-no-icon"
                  placeholder="e.g. deposit tag from the exchange"
                  value={bookMemo}
                  onChange={(e) => setBookMemo(e.target.value)}
                  maxLength={2048}
                />
                {bookAddressCheck.verified && (
                  <span className="field-hint warning">
                    Verified exchange deposit account. The memo/tag is required —
                    copy it exactly from the exchange&apos;s deposit page.
                  </span>
                )}
                {!bookAddressCheck.verified && bookAddressCheck.reason && (
                  <span className="field-hint warning">
                    This name resembles{" "}
                    {bookAddressCheck.closest ? `@${bookAddressCheck.closest}` : "a verified exchange"}{" "}
                    but is not on the verified list. Double-check every character.
                  </span>
                )}
              </div>

              <div className="form-actions" style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button type="submit" className="btn btn-primary" style={{ flex: 1 }}>
                  {editingId ? <Pencil size={14} /> : <Plus size={14} />}
                  {editingId ? "Save changes" : "Add address"}
                </button>
                {editingId && (
                  <button type="button" className="btn btn-secondary" onClick={resetBookForm}>
                    Cancel
                  </button>
                )}
              </div>
            </form>

            <div style={{ marginTop: 22, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
                <h4 style={{ fontSize: "0.9rem", margin: 0, display: "flex", alignItems: "center", gap: 6 }}>
                  <BookUser size={15} /> Saved Recipients
                </h4>
                <span className="badge badge-muted">{bookEntries.length}</span>
              </div>

              {bookEntries.length === 0 ? (
                <p style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                  No saved addresses yet. Add one above, or tick “Save this
                  recipient to my address book” while sending.
                </p>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {bookChecks.map(({ entry, check }) => {
                    const isExchange = check.verified;
                    const isLookalike = !isExchange && Boolean(check.reason);
                    return (
                      <div key={entry.id} className="address-book-row">
                        <div className="address-book-main">
                          <div className="address-book-head">
                            <strong>{entry.title}</strong>
                            {isExchange && (
                              <span className="badge badge-warning">
                                <ShieldCheck size={11} /> Exchange
                              </span>
                            )}
                            {isLookalike && (
                              <span className="badge badge-error">
                                <AlertTriangle size={11} /> Lookalike
                              </span>
                            )}
                          </div>
                          <div className="address-book-account">@{entry.address}</div>
                          {entry.memo && (
                            <div className="address-book-memo">Memo: {entry.memo}</div>
                          )}
                          {isExchange && (
                            <span className="field-hint warning">
                              Deposit memo/tag required — confirm it on the
                              exchange&apos;s official page.
                            </span>
                          )}
                          {isLookalike && (
                            <span className="field-hint warning">
                              Not a verified exchange account
                              {check.closest ? ` — resembles @${check.closest}` : ""}.
                            </span>
                          )}
                        </div>
                        <div className="address-book-actions">
                          {confirmDeleteId === entry.id ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-outline btn-sm"
                                style={{ borderColor: "var(--error)", color: "var(--error)" }}
                                onClick={() => handleDeleteEntry(entry.id)}
                              >
                                <Trash2 size={13} /> Delete
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                Keep
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => handleUseEntry(entry)}
                              >
                                <Send size={13} /> Use
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => handleEditEntry(entry)}
                              >
                                <Pencil size={13} /> Edit
                              </button>
                              <button
                                type="button"
                                className="btn btn-outline btn-sm"
                                aria-label={`Delete ${entry.title}`}
                                title="Delete address"
                                onClick={() => setConfirmDeleteId(entry.id)}
                              >
                                <Trash2 size={13} />
                              </button>
                            </>
                          )}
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
              <Wallet size={18} style={{ color: "var(--primary)" }} />
              Wallet Balances
            </h3>
            <div className="summary-list">
              <div className="summary-row">
                <span className="summary-row-label">Liquid {assetSymbol("STEEM")}</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(parseChainAmount(accountData?.balance), numberFormat, 3)}
                  </PrivateAmount>
                  <span className="summary-row-fiat">
                    {displayUsd(parseChainAmount(accountData?.balance), prices?.steem ?? null)}
                  </span>
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Liquid {assetSymbol("SBD")}</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(parseChainAmount(accountData?.sbd_balance), numberFormat, 3)}
                  </PrivateAmount>
                  <span className="summary-row-fiat">
                    {displayUsd(parseChainAmount(accountData?.sbd_balance), prices?.sbd ?? null)}
                  </span>
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Savings {assetSymbol("STEEM")}</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(parseChainAmount(accountData?.savings_balance), numberFormat, 3)}
                  </PrivateAmount>
                  <span className="summary-row-fiat">
                    {displayUsd(parseChainAmount(accountData?.savings_balance), prices?.steem ?? null)}
                  </span>
                </span>
              </div>
              <div className="summary-row">
                <span className="summary-row-label">Savings {assetSymbol("SBD")}</span>
                <span className="summary-row-value balance-amount">
                  <PrivateAmount>
                    {formatNumber(parseChainAmount(accountData?.savings_sbd_balance), numberFormat, 3)}
                  </PrivateAmount>
                  <span className="summary-row-fiat">
                    {displayUsd(parseChainAmount(accountData?.savings_sbd_balance), prices?.sbd ?? null)}
                  </span>
                </span>
              </div>
            </div>
          </div>

          <div className="glass-card">
            <h3 className="card-title">
              <ShieldCheck size={18} style={{ color: "var(--success)" }} />
              Transfer Safety
            </h3>
            <p
              style={{
                fontSize: "0.8rem",
                color: "var(--text-secondary)",
                lineHeight: 1.55,
              }}
            >
              Every transfer is reviewed in a confirmation dialog and signed with
              your active key. Memos are encrypted end-to-end when the recipient
              has a memo key.
            </p>
            {prices && (
              <div className="transfer-price-note">
                <span>
                  1 {assetSymbol("STEEM")} ≈{" "}
                  {formatFiatPrice(
                    usdToDisplay(prices.steem, currency, prices),
                    currency,
                    numberFormat,
                  )}
                </span>
                <span>
                  1 {assetSymbol("SBD")} ≈{" "}
                  {formatFiatPrice(
                    usdToDisplay(prices.sbd, currency, prices),
                    currency,
                    numberFormat,
                  )}
                </span>
                <span className="transfer-price-age">
                  {prices.source === "live" ? "Live" : "Cached"} ·{" "}
                  {formatPriceAge(prices.fetchedAt)}
                </span>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
};
