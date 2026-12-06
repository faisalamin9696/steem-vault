import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Braces,
  Check,
  CircleAlert,
  CircleCheck,
  ClipboardPaste,
  Copy,
  Download,
  FileText,
  Hourglass,
  Info,
  KeyRound,
  Layers,
  Link2,
  PenLine,
  PiggyBank,
  RefreshCw,
  RotateCcw,
  Send,
  Share2,
  ShieldCheck,
  Signature as SignatureIcon,
  Timer,
  Trash2,
  TriangleAlert,
  Upload,
  UserRoundCheck,
  UsersRound,
  Zap,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Client } from "../lib/steemClient";
import { AccountAuthority, AccountData, ConfirmationOptions } from "../types";
import { fetchAccount } from "../lib/steem";
import { assetSymbol } from "../lib/network";
import { samePublicKey } from "../lib/validation";
import { vault } from "../lib/vault";
import { CustomOp, validateCustomOperations } from "../lib/customOps";
import {
  MULTISIG_MAX_MINUTES,
  InvalidSignature,
  MULTISIG_ROLES,
  MultisigRole,
  MultisigSignature,
  MultisigTransaction,
  WeightSummary,
  buildMultisigPackage,
  buildMultisigTransaction,
  clampExpirationMinutes,
  formatRemaining,
  mergeSignatures,
  parseMultisigPackage,
  parseSignatureInput,
  prepareSignatures,
  remainingMs,
  shortenKey,
  summarizeAuthority,
  transactionFingerprint,
} from "../lib/multisig";

interface MultiSigProps {
  accountData: AccountData | null;
  accountName: string;
  client: Client;
  keyRevision: number;
  onConfirm: (options: ConfirmationOptions) => Promise<boolean>;
  onBroadcastSigned: (signed: any, successMsg: string) => Promise<any>;
  onNavigate: (tab: string) => void;
}

type TemplateId =
  | "transfer"
  | "power-up"
  | "savings"
  | "delegate"
  | "custom-json"
  | "advanced";

interface TemplateOption {
  id: TemplateId;
  label: string;
  description: string;
  icon: LucideIcon;
}

const TEMPLATE_OPTIONS: TemplateOption[] = [
  {
    id: "transfer",
    label: "Transfer",
    description: `Send ${assetSymbol("STEEM")} or ${assetSymbol("SBD")} to an account`,
    icon: Send,
  },
  {
    id: "power-up",
    label: "Power up",
    description: `Lock liquid ${assetSymbol("STEEM")} into Steem Power`,
    icon: Zap,
  },
  {
    id: "savings",
    label: "Savings",
    description: "Move tokens into the savings vault",
    icon: PiggyBank,
  },
  {
    id: "delegate",
    label: "Delegate",
    description: "Delegate VESTS to another account",
    icon: UsersRound,
  },
  {
    id: "custom-json",
    label: "Custom JSON",
    description: "Publish an app-level JSON action",
    icon: FileText,
  },
  {
    id: "advanced",
    label: "Advanced",
    description: "Paste a raw operations array",
    icon: Braces,
  },
];

const STEPS = [
  { id: 1, label: "Rule", hint: "Authority", icon: ShieldCheck },
  { id: 2, label: "Compose", hint: "Operations", icon: PenLine },
  { id: 3, label: "Signatures", hint: "Collect", icon: SignatureIcon },
  { id: 4, label: "Broadcast", hint: "Send", icon: Send },
];

const DRAFT_KEY = "steem_multisig_draft_v1";
const HISTORY_KEY = "steem_multisig_history_v1";
const WINDOW_PRESETS = [15, 30, 45, 60];

interface HistoryEntry {
  id: string;
  account: string;
  authority: MultisigRole;
  threshold: number;
  operationCount: number;
  signatures: number;
  txId: string;
  broadcastAt: string;
}

interface Draft {
  targetAccount: string;
  authority: MultisigRole;
  transaction: MultisigTransaction;
  signatures: MultisigSignature[];
  savedAt: number;
}

function readHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 20) : [];
  } catch {
    return [];
  }
}

function readDraft(): Draft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Draft>;
    if (
      typeof parsed.targetAccount !== "string" ||
      !MULTISIG_ROLES.includes(parsed.authority as MultisigRole) ||
      !parsed.transaction ||
      !Array.isArray(parsed.signatures)
    ) {
      return null;
    }
    return parsed as Draft;
  } catch {
    return null;
  }
}

function formatAsset(value: string, symbol: "STEEM" | "SBD"): string {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("Enter a positive amount.");
  }
  return `${parsed.toFixed(3)} ${assetSymbol(symbol)}`;
}

function formatVests(value: string): string {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("Enter a positive VESTS amount.");
  }
  return `${parsed.toFixed(6)} VESTS`;
}

function authoritySlots(authority: AccountAuthority | undefined) {
  return [
    ...(authority?.key_auths ?? []).map(([key, weight]) => ({
      id: `key:${key}`,
      kind: "key" as const,
      value: key,
      weight,
    })),
    ...(authority?.account_auths ?? []).map(([account, weight]) => ({
      id: `account:${account}`,
      kind: "account" as const,
      value: account,
      weight,
    })),
  ];
}

export const MultiSig: React.FC<MultiSigProps> = ({
  accountData,
  accountName,
  client,
  keyRevision,
  onConfirm,
  onBroadcastSigned,
  onNavigate,
}) => {
  const [step, setStep] = useState(1);
  const [targetAccount, setTargetAccount] = useState(accountName.toLowerCase());
  const [targetInfo, setTargetInfo] = useState<AccountData | null>(null);
  const [isLoadingAccount, setIsLoadingAccount] = useState(false);
  const [accountError, setAccountError] = useState("");
  const [role, setRole] = useState<MultisigRole>("active");

  const [template, setTemplate] = useState<TemplateId>("transfer");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [asset, setAsset] = useState<"STEEM" | "SBD">("STEEM");
  const [memo, setMemo] = useState("");
  const [delegatee, setDelegatee] = useState("");
  const [vests, setVests] = useState("");
  const [customId, setCustomId] = useState("");
  const [customJson, setCustomJson] = useState('{\n  "app": "steemvault"\n}');
  const [advancedJson, setAdvancedJson] = useState(
    '[\n  ["transfer", {\n    "from": "' +
      accountName +
      '",\n    "to": "alice",\n    "amount": "1.000 ' +
      assetSymbol("STEEM") +
      '",\n    "memo": ""\n  }]\n]',
  );
  const [expirationMinutes, setExpirationMinutes] = useState(30);

  const [transaction, setTransaction] = useState<MultisigTransaction | null>(null);
  const [signatures, setSignatures] = useState<MultisigSignature[]>([]);
  const [signatureInput, setSignatureInput] = useState("");
  const [requestInput, setRequestInput] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [signerAccounts, setSignerAccounts] = useState<
    Record<string, AccountData | null>
  >({});

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [isBuilding, setIsBuilding] = useState(false);
  const [isSigning, setIsSigning] = useState(false);
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [broadcastResult, setBroadcastResult] = useState<{ id?: string } | null>(
    null,
  );
  const [now, setNow] = useState(Date.now());
  const [history, setHistory] = useState<HistoryEntry[]>(readHistory);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const didInit = useRef(false);

  const loadAccountInfo = useCallback(
    async (name: string): Promise<AccountData | null> => {
      const lower = name.trim().toLowerCase();
      if (!lower) return null;
      setIsLoadingAccount(true);
      setAccountError("");
      try {
        const data =
          lower === accountName.toLowerCase() && accountData
            ? accountData
            : await fetchAccount(client, lower);
        if (!data) {
          setTargetInfo(null);
          setAccountError(`@${lower} was not found on this node.`);
          return null;
        }
        setTargetInfo(data);
        return data;
      } catch (err) {
        setTargetInfo(null);
        setAccountError(
          `Could not load @${lower}: ${(err as Error).message}`,
        );
        return null;
      } finally {
        setIsLoadingAccount(false);
      }
    },
    [accountData, accountName, client],
  );

  // Restore a draft once, otherwise load the active account.
  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;

    const draft = readDraft();
    if (draft && remainingMs(draft.transaction) > 0) {
      setTargetAccount(draft.targetAccount);
      setRole(draft.authority);
      setTransaction(draft.transaction);
      setSignatures(draft.signatures ?? []);
      setStep(3);
      setNotice("Restored your last multisig draft from this device.");
      void loadAccountInfo(draft.targetAccount);
      return;
    }

    if (draft) {
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        // Best-effort cleanup.
      }
    }

    const initial = accountName.trim().toLowerCase();
    setTargetAccount(initial);
    if (initial) void loadAccountInfo(initial);
  }, [accountName, loadAccountInfo]);

  // Keep the working draft on-device (never private keys).
  useEffect(() => {
    if (!transaction) return;
    try {
      const draft: Draft = {
        targetAccount,
        authority: role,
        transaction,
        signatures,
        savedAt: Date.now(),
      };
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      // Draft persistence is best-effort.
    }
  }, [transaction, signatures, targetAccount, role]);

  useEffect(() => {
    if (!transaction) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [transaction]);

  const authority = targetInfo ? targetInfo[role] : undefined;

  // Resolve account authorities so signatures can be verified against them.
  useEffect(() => {
    const names = (authority?.account_auths ?? []).map(([name]) => name);
    if (!names.length) {
      setSignerAccounts({});
      return;
    }
    let cancelled = false;
    (async () => {
      const entries = await Promise.all(
        names.map(async (name) => {
          try {
            return [name, await fetchAccount(client, name)] as const;
          } catch {
            return [name, null] as const;
          }
        }),
      );
      if (!cancelled) {
        setSignerAccounts(Object.fromEntries(entries));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authority, client]);

  const [prepared, setPrepared] = useState<{
    valid: MultisigSignature[];
    invalid: InvalidSignature[];
  }>({ valid: [], invalid: [] });

  useEffect(() => {
    let cancelled = false;
    if (!transaction) {
      setPrepared({ valid: [], invalid: [] });
      return () => {
        cancelled = true;
      };
    }
    void prepareSignatures(transaction, signatures, client.nodeUrl)
      .then((result) => {
        if (!cancelled) setPrepared(result);
      })
      .catch(() => {
        if (!cancelled) setPrepared({ valid: [], invalid: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [transaction, signatures, client.nodeUrl]);

  const summary: WeightSummary | null = useMemo(() => {
    if (!authority) return null;
    return summarizeAuthority(authority, prepared.valid, role, signerAccounts);
  }, [authority, prepared.valid, role, signerAccounts]);

  const remaining = transaction ? remainingMs(transaction, now) : 0;
  const expired = Boolean(transaction) && remaining <= 0;

  const [fingerprint, setFingerprint] = useState("");
  useEffect(() => {
    let cancelled = false;
    if (!transaction) {
      setFingerprint("");
      return () => {
        cancelled = true;
      };
    }
    void transactionFingerprint(transaction, client.nodeUrl)
      .then((value) => {
        if (!cancelled) setFingerprint(value);
      })
      .catch(() => {
        if (!cancelled) setFingerprint("");
      });
    return () => {
      cancelled = true;
    };
  }, [transaction, client.nodeUrl]);

  const [localPublicKey, setLocalPublicKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!accountName || !vault.hasKey(accountName, role)) {
      setLocalPublicKey(null);
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      try {
        const publicKey = await vault.publicKey(accountName, role);
        if (!cancelled) setLocalPublicKey(publicKey);
      } catch {
        if (!cancelled) setLocalPublicKey(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [accountName, role, keyRevision]);

  const currentRoleAuthority =
    accountData?.[role] ??
    (targetAccount === accountName.toLowerCase() ? targetInfo?.[role] : undefined);

  const localSlot = summary?.slots.find((slot) => {
    if (slot.signed || !localPublicKey) return false;
    if (slot.kind === "key") return samePublicKey(slot.value, localPublicKey);
    if (slot.value !== accountName) return false;
    return (currentRoleAuthority?.key_auths ?? []).some(([key]) =>
      samePublicKey(key, localPublicKey),
    );
  });
  const canSignLocally = Boolean(localSlot && localPublicKey);

  const slots = authoritySlots(authority);
  const totalWeight = slots.reduce((sum, slot) => sum + slot.weight, 0);
  const maxWeight = slots.reduce((max, slot) => Math.max(max, slot.weight), 0);
  const threshold = authority?.weight_threshold ?? 0;
  const needsMultiple = threshold > maxWeight;
  const minimumSigners = maxWeight > 0 ? Math.ceil(threshold / maxWeight) : 0;

  const packageJson = useMemo(() => {
    if (!transaction || !authority) return "";
    return JSON.stringify(
      buildMultisigPackage({
        account: targetAccount,
        authority: role,
        threshold: authority.weight_threshold,
        transaction,
        signatures: prepared.valid,
      }),
      null,
      2,
    );
  }, [transaction, authority, targetAccount, role, prepared.valid]);

  const buildCurrentOps = (): CustomOp[] => {
    const account = targetAccount.trim().toLowerCase();
    switch (template) {
      case "transfer":
        return [
          [
            "transfer",
            {
              from: account,
              to: to.trim().toLowerCase(),
              amount: formatAsset(amount, asset),
              memo,
            },
          ],
        ];
      case "power-up":
        return [
          [
            "transfer_to_vesting",
            {
              from: account,
              to: account,
              amount: formatAsset(amount, "STEEM"),
            },
          ],
        ];
      case "savings":
        return [
          [
            "transfer_to_savings",
            {
              from: account,
              to: account,
              amount: formatAsset(amount, asset),
              memo,
            },
          ],
        ];
      case "delegate":
        return [
          [
            "delegate_vesting_shares",
            {
              delegator: account,
              delegatee: delegatee.trim().toLowerCase(),
              vesting_shares: formatVests(vests),
            },
          ],
        ];
      case "custom-json": {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(customJson);
        } catch {
          throw new Error("Custom JSON must be valid JSON.");
        }
        return [
          [
            "custom_json",
            {
              required_auths: role === "posting" ? [] : [account],
              required_posting_auths: role === "posting" ? [account] : [],
              id: customId.trim(),
              json: JSON.stringify(parsedJson),
            },
          ],
        ];
      }
      case "advanced": {
        const validation = validateCustomOperations(advancedJson);
        if (!validation.ok) {
          throw new Error(validation.errors[0] ?? "The operations are invalid.");
        }
        return validation.ops;
      }
      default:
        return [];
    }
  };

  const preview = useMemo(() => {
    try {
      return { ops: buildCurrentOps(), error: "" };
    } catch (err) {
      return { ops: [] as CustomOp[], error: (err as Error).message };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    template,
    targetAccount,
    to,
    amount,
    asset,
    memo,
    delegatee,
    vests,
    customId,
    customJson,
    advancedJson,
    role,
  ]);

  const handleLoadTarget = async () => {
    setError("");
    setNotice("");
    const loaded = await loadAccountInfo(targetAccount);
    if (loaded) {
      setNotice(`Loaded the ${role} authority for @${targetAccount}.`);
    }
  };

  const handleBuild = async () => {
    setError("");
    setNotice("");

    let ops: CustomOp[];
    try {
      ops = buildCurrentOps();
    } catch (err) {
      setError((err as Error).message);
      return;
    }

    const validation = validateCustomOperations(JSON.stringify(ops));
    if (!validation.ok) {
      setError(validation.errors.join(" "));
      return;
    }

    if (validation.requiredRole && validation.requiredRole !== role) {
      setError(
        `These operations need ${validation.requiredRole} authority, but ${role} is selected. Change the authority or the operations.`,
      );
      return;
    }

    if (transaction && signatures.length > 0) {
      const accepted = await onConfirm({
        title: "Rebuild this transaction?",
        description:
          "Rebuilding changes the transaction digest and invalidates every signature already collected.",
        details: [
          { label: "Collected signatures", value: String(signatures.length) },
          { label: "Account", value: `@${targetAccount}` },
          { label: "Authority", value: role },
        ],
        danger: true,
        confirmLabel: "Rebuild",
      });
      if (!accepted) return;
    }

    setIsBuilding(true);
    try {
      const tx = await buildMultisigTransaction(
        client,
        ops,
        clampExpirationMinutes(expirationMinutes),
      );
      setTransaction(tx);
      setSignatures([]);
      setBroadcastResult(null);
      setStep(3);
      setNotice(
        "Transaction built. Share the request package with the co-signers.",
      );
    } catch (err) {
      setError(`Could not build the transaction: ${(err as Error).message}`);
    } finally {
      setIsBuilding(false);
    }
  };

  const handleSignLocal = async () => {
    if (!transaction || !localPublicKey) return;
    setError("");
    setNotice("");
    const confirmation = await onConfirm({
      title: "Sign this multisig transaction?",
      description:
        "Local multisig signing requires your master password. The signature is added but the transaction is not broadcast.",
      details: [
        { label: "Account", value: `@${accountName}` },
        { label: "Authority", value: role },
        {
          label: "Operations",
          value: String((transaction as any).operations?.length ?? 0),
        },
        {
          label: "Expires",
          value: String((transaction as any).expiration ?? "—"),
        },
      ],
      requirePassword: true,
      confirmLabel: "Sign Locally",
    });
    if (!confirmation) return;
    setIsSigning(true);
    try {
      const signature = await vault.signTransaction(
        transaction,
        accountName,
        role,
        client.nodeUrl,
      );
      const verified = await prepareSignatures(
        transaction,
        [{ signature, publicKey: "", signer: accountName }],
        client.nodeUrl,
      );
      if (!verified.valid.length) {
        throw new Error(
          verified.invalid[0]?.error ?? "The local key could not sign this transaction.",
        );
      }
      setSignatures((prev) => mergeSignatures(prev, verified.valid));
      setNotice(`Signature added for @${accountName}.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setIsSigning(false);
    }
  };

  const handleAddSignature = async () => {
    if (!transaction) {
      setError("Build or open a transaction before adding a signature.");
      return;
    }
    setError("");
    setNotice("");
    try {
      const parsed = parseSignatureInput(signatureInput);
      if (parsed.package) {
        if (
          parsed.package.account !== targetAccount ||
          parsed.package.authority !== role
        ) {
          throw new Error(
            "This request belongs to a different account or authority.",
          );
        }
        if (
          (await transactionFingerprint(
            parsed.package.transaction,
            client.nodeUrl,
          )) !== fingerprint
        ) {
          throw new Error(
            "This request contains a different transaction. Load it with Open request instead.",
          );
        }
      }

      const verified = await prepareSignatures(
        transaction,
        parsed.signatures,
        client.nodeUrl,
      );
      if (!verified.valid.length) {
        throw new Error(
          verified.invalid[0]?.error ?? "No valid signature was found.",
        );
      }
      setSignatures((prev) => mergeSignatures(prev, verified.valid));
      setSignatureInput("");
      setNotice(`Added ${verified.valid.length} verified signature(s).`);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleCopyPackage = async () => {
    if (!packageJson) return;
    try {
      await navigator.clipboard.writeText(packageJson);
      setNotice("Request package copied. Send it to the next signer.");
    } catch {
      setError("Clipboard access failed. Use Download instead.");
    }
  };

  const handleDownloadPackage = () => {
    if (!packageJson) return;
    const blob = new Blob([packageJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `steemvault-multisig-${targetAccount}-${Date.now()}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    setNotice("Request package downloaded.");
  };

  const importRequest = async (raw: string) => {
    setError("");
    setNotice("");
    try {
      const pkg = parseMultisigPackage(raw);
      setTargetAccount(pkg.account);
      setRole(pkg.authority);
      setTransaction(pkg.transaction);
      setSignatures(pkg.signatures);
      setStep(3);
      setBroadcastResult(null);
      setRequestInput("");
      setShowImport(false);
      setNotice("Request loaded. Verify the transaction before signing.");
      const info = await loadAccountInfo(pkg.account);
      const onChainAuthority = info?.[pkg.authority];
      if (!onChainAuthority) {
        setError(`@${pkg.account} has no ${pkg.authority} authority.`);
      } else if (onChainAuthority.weight_threshold !== pkg.threshold) {
        setError(
          `The on-chain ${pkg.authority} threshold is ${onChainAuthority.weight_threshold}, but this request was built for ${pkg.threshold}. Ask the creator to rebuild it.`,
        );
      } else if (remainingMs(pkg.transaction) <= 0) {
        setError("This request has expired. Ask the creator to rebuild it.");
      }
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const handleImportRequest = () => {
    if (!requestInput.trim()) {
      setError("Paste a multisig request package first.");
      return;
    }
    void importRequest(requestInput);
  };

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      await importRequest(text);
    } catch (err) {
      setError(`Could not read the request file: ${(err as Error).message}`);
    }
  };

  const handleBroadcast = async () => {
    if (!transaction || !summary?.ready || expired) return;

    const accepted = await onConfirm({
      title: "Broadcast this multisig transaction?",
      description:
        "The collected signatures satisfy the authority threshold. Broadcasting is irreversible.",
      details: [
        { label: "Account", value: `@${targetAccount}` },
        { label: "Authority", value: role },
        {
          label: "Authority weight",
          value: `${summary.collected} / ${summary.threshold}`,
        },
        { label: "Signatures", value: String(prepared.valid.length) },
        { label: "Operations", value: String(transaction.operations.length) },
        {
          label: "Expires",
          value: new Date(`${transaction.expiration}Z`).toLocaleString(),
        },
        { label: "Fingerprint", value: fingerprint.slice(0, 24), mono: true },
      ],
      confirmLabel: "Broadcast",
    });
    if (!accepted) return;

    setIsBroadcasting(true);
    setError("");
    try {
      const signed = {
        ...transaction,
        signatures: prepared.valid.map((item) => item.signature),
      };
      const result = await onBroadcastSigned(
        signed,
        `Multisig transaction broadcast for @${targetAccount}.`,
      );
      const entry: HistoryEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        account: targetAccount,
        authority: role,
        threshold: summary.threshold,
        operationCount: transaction.operations.length,
        signatures: prepared.valid.length,
        txId: String(result?.id ?? ""),
        broadcastAt: new Date().toISOString(),
      };
      const nextHistory = [entry, ...history].slice(0, 20);
      setHistory(nextHistory);
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(nextHistory));
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        // History persistence is best-effort.
      }
      setBroadcastResult({ id: result?.id });
      setStep(4);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setIsBroadcasting(false);
    }
  };

  const handleNewRequest = () => {
    setTransaction(null);
    setSignatures([]);
    setSignatureInput("");
    setStep(1);
    setBroadcastResult(null);
    setError("");
    setNotice("");
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch {
      // Best-effort cleanup.
    }
  };

  const removeSignature = (signature: string) => {
    setSignatures((prev) =>
      prev.filter((item) => item.signature.toLowerCase() !== signature.toLowerCase()),
    );
    setNotice("Signature removed.");
  };

  const canOpenStep = (target: number) => {
    if (target === 1) return true;
    if (target === 2) return Boolean(targetInfo && authority);
    return Boolean(transaction);
  };

  const collectedPct = summary
    ? Math.min(100, (summary.collected / Math.max(1, summary.threshold)) * 100)
    : 0;
  const thresholdPct =
    totalWeight > 0 ? Math.min(100, (threshold / totalWeight) * 100) : 0;

  const renderStepOne = () => (
    <div className="ms-layout">
      <section className="glass-card ms-card">
        <header className="ms-card-head">
          <span className="ms-card-step">01</span>
          <div>
            <h3>Choose the signing rule</h3>
            <p>The authority whose weight must approve this transaction.</p>
          </div>
        </header>

        <div className="form-grid">
          <div className="form-group form-span-2">
            <label>Multisig account</label>
            <div className="ms-inline-input">
              <span>@</span>
              <input
                className="form-control"
                value={targetAccount}
                onChange={(event) =>
                  setTargetAccount(event.target.value.toLowerCase().trim())
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleLoadTarget();
                  }
                }}
                placeholder="treasury account"
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleLoadTarget()}
                disabled={isLoadingAccount || !targetAccount}
              >
                {isLoadingAccount ? (
                  <RefreshCw size={14} className="ms-spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                Load
              </button>
            </div>
            {accountError && (
              <span className="field-hint warning">{accountError}</span>
            )}
          </div>

          <div className="form-group form-span-2">
            <label>Authority level</label>
            <div className="ms-role-row">
              {MULTISIG_ROLES.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={`ms-role-btn ${role === option ? "active" : ""}`}
                  onClick={() => setRole(option)}
                >
                  <span>{option}</span>
                  <small>
                    {targetInfo?.[option]
                      ? `${targetInfo[option].weight_threshold} weight`
                      : "not loaded"}
                  </small>
                </button>
              ))}
            </div>
          </div>
        </div>

        {targetInfo && authority ? (
          <div className="ms-authority">
            <div className="ms-authority-top">
              <div>
                <span className="ms-eyebrow">Authority map</span>
                <strong>
                  {authority.weight_threshold} weight required · {role}
                </strong>
              </div>
              <span
                className={`badge ${needsMultiple ? "badge-warning" : "badge-info"}`}
              >
                {needsMultiple ? "Multi-signature" : "Single signer"}
              </span>
            </div>

            <div className="ms-slots">
              {slots.map((slot) => (
                <div className="ms-slot" key={slot.id}>
                  <span className="ms-slot-icon">
                    {slot.kind === "key" ? (
                      <KeyRound size={14} />
                    ) : (
                      <UserRoundCheck size={14} />
                    )}
                  </span>
                  <div className="ms-slot-copy">
                    <strong>
                      {slot.kind === "key"
                        ? shortenKey(slot.value)
                        : `@${slot.value}`}
                    </strong>
                    <span>
                      {slot.kind === "key" ? "Public key" : "Account authority"}
                    </span>
                  </div>
                  <span className="ms-slot-weight">{slot.weight} weight</span>
                </div>
              ))}
              {slots.length === 0 && (
                <div className="ms-empty">
                  <Info size={15} />
                  This authority has no signers configured.
                </div>
              )}
            </div>

            <div className="ms-authority-foot">
              <span>
                <strong>{totalWeight}</strong> total weight
              </span>
              <span>
                <strong>{maxWeight}</strong> largest single signer
              </span>
              <span>
                <strong>{minimumSigners}</strong> minimum signer
                {minimumSigners === 1 ? "" : "s"}
              </span>
            </div>

            {!needsMultiple && (
              <div className="inline-alert warning">
                <TriangleAlert size={14} />
                <span>
                  This authority can be satisfied by a single signer. Multisig is
                  optional here, but the same step-by-step flow still works.
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="ms-empty ms-empty-large">
            <UsersRound size={22} />
            <div>
              <strong>Load an account to see its authority map.</strong>
              <span>
                The map shows every key and account that can approve a
                transaction, with its weight.
              </span>
            </div>
          </div>
        )}

        <div className="ms-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setStep(2)}
            disabled={!targetInfo || !authority}
          >
            Continue to compose
            <ArrowRight size={15} />
          </button>
        </div>
      </section>

      <aside className="page-stack">
        <div className="glass-card ms-side-card">
          <h3>
            <Layers size={16} />
            How this room works
          </h3>
          <ol className="ms-steps-list">
            <li>
              <span>1</span>
              <div>
                <strong>Pick the rule</strong>
                <p>Choose the account and authority that must approve.</p>
              </div>
            </li>
            <li>
              <span>2</span>
              <div>
                <strong>Compose once</strong>
                <p>Build one immutable transaction with a shared expiry.</p>
              </div>
            </li>
            <li>
              <span>3</span>
              <div>
                <strong>Collect signatures</strong>
                <p>
                  Every co-signer signs the same digest. Weight is counted
                  automatically.
                </p>
              </div>
            </li>
            <li>
              <span>4</span>
              <div>
                <strong>Broadcast</strong>
                <p>Send only after the authority threshold is met.</p>
              </div>
            </li>
          </ol>
        </div>

        <div className="glass-card ms-side-card">
          <h3>
            <Hourglass size={16} />
            Recent broadcasts
          </h3>
          {history.length === 0 ? (
            <p className="ms-muted">No multisig broadcasts on this device yet.</p>
          ) : (
            <div className="ms-history">
              {history.slice(0, 5).map((entry) => (
                <div className="ms-history-row" key={entry.id}>
                  <span className="ms-history-icon">
                    <Check size={12} />
                  </span>
                  <div>
                    <strong>@{entry.account}</strong>
                    <span>
                      {entry.authority} · {entry.signatures} signatures ·{" "}
                      {new Date(entry.broadcastAt).toLocaleDateString()}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );

  const renderStepTwo = () => (
    <div className="ms-layout">
      <section className="glass-card ms-card">
        <header className="ms-card-head">
          <span className="ms-card-step">02</span>
          <div>
            <h3>Compose the transaction</h3>
            <p>
              Build it once. Every signer will sign exactly this transaction and
              its expiry.
            </p>
          </div>
        </header>

        <div className="ms-template-grid">
          {TEMPLATE_OPTIONS.map((option) => {
            const Icon = option.icon;
            return (
              <button
                key={option.id}
                type="button"
                className={`ms-template ${template === option.id ? "active" : ""}`}
                onClick={() => setTemplate(option.id)}
              >
                <span className="ms-template-icon">
                  <Icon size={16} />
                </span>
                <span className="ms-template-text">
                  <strong>{option.label}</strong>
                  <small>{option.description}</small>
                </span>
              </button>
            );
          })}
        </div>

        <div className="form-grid">
          {template === "transfer" && (
            <div className="form-group">
              <label>Recipient</label>
              <div className="ms-inline-input ms-inline-input--plain">
                <span>@</span>
                <input
                  className="form-control"
                  value={to}
                  onChange={(event) =>
                    setTo(event.target.value.toLowerCase().trim())
                  }
                  placeholder="alice"
                />
              </div>
            </div>
          )}

          {(template === "transfer" || template === "savings") && (
            <div className="form-group">
              <label>Amount</label>
              <div className="ms-amount-row">
                <input
                  type="number"
                  min="0.001"
                  step="0.001"
                  className="form-control form-control-no-icon"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder="1.000"
                />
                <select
                  className="select-control"
                  value={asset}
                  onChange={(event) =>
                    setAsset(event.target.value as "STEEM" | "SBD")
                  }
                >
                  <option value="STEEM">{assetSymbol("STEEM")}</option>
                  <option value="SBD">{assetSymbol("SBD")}</option>
                </select>
              </div>
            </div>
          )}

          {(template === "transfer" || template === "savings") && (
            <div className="form-group form-span-2">
              <label>Memo</label>
              <input
                className="form-control form-control-no-icon"
                value={memo}
                onChange={(event) => setMemo(event.target.value)}
                placeholder="Optional memo"
                maxLength={2048}
              />
            </div>
          )}

          {template === "power-up" && (
            <div className="form-group">
              <label>{assetSymbol("STEEM")} to power up</label>
              <input
                type="number"
                min="0.001"
                step="0.001"
                className="form-control form-control-no-icon"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                placeholder="10.000"
              />
              <span className="field-hint">
                Powered up to @{targetAccount}. Liquid {assetSymbol("STEEM")} becomes Steem Power.
              </span>
            </div>
          )}

          {template === "delegate" && (
            <>
              <div className="form-group">
                <label>Delegatee</label>
                <div className="ms-inline-input ms-inline-input--plain">
                  <span>@</span>
                  <input
                    className="form-control"
                    value={delegatee}
                    onChange={(event) =>
                      setDelegatee(event.target.value.toLowerCase().trim())
                    }
                    placeholder="alice"
                  />
                </div>
              </div>
              <div className="form-group">
                <label>VESTS to delegate</label>
                <input
                  type="number"
                  min="0.000001"
                  step="0.000001"
                  className="form-control form-control-no-icon"
                  value={vests}
                  onChange={(event) => setVests(event.target.value)}
                  placeholder="1000.000000"
                />
                <span className="field-hint">
                  VESTS is the on-chain unit. The chain converts it to SP.
                </span>
              </div>
            </>
          )}

          {template === "custom-json" && (
            <>
              <div className="form-group">
                <label>Custom JSON ID</label>
                <input
                  className="form-control form-control-no-icon"
                  value={customId}
                  onChange={(event) => setCustomId(event.target.value)}
                  placeholder="e.g. follow"
                  maxLength={32}
                />
                <span className="field-hint">
                  Lowercase letters, digits and underscores only.
                </span>
              </div>
              <div className="form-group form-span-2">
                <label>JSON payload</label>
                <textarea
                  className="form-control ms-textarea"
                  rows={7}
                  value={customJson}
                  onChange={(event) => setCustomJson(event.target.value)}
                />
              </div>
            </>
          )}

          {template === "advanced" && (
            <div className="form-group form-span-2">
              <label>Raw operations array</label>
              <textarea
                className="form-control ms-textarea ms-textarea-code"
                rows={11}
                value={advancedJson}
                onChange={(event) => setAdvancedJson(event.target.value)}
                spellCheck={false}
              />
              <span className="field-hint">
                Paste the same shape used by the Custom tab:{" "}
                {"[[\"operation\", { ... }]]."}
              </span>
            </div>
          )}

          <div className="form-group form-span-2">
            <label>Transaction window</label>
            <div className="ms-window-row">
              {WINDOW_PRESETS.map((minutes) => (
                <button
                  key={minutes}
                  type="button"
                  className={`ms-window-btn ${expirationMinutes === minutes ? "active" : ""}`}
                  onClick={() => setExpirationMinutes(minutes)}
                >
                  {minutes} min
                </button>
              ))}
            </div>
            <span className="field-hint">
              Steem caps transactions at {MULTISIG_MAX_MINUTES} minutes. All
              signatures must arrive before this window closes.
            </span>
          </div>
        </div>

        <div className="ms-preview">
          <div className="ms-preview-head">
            <span>
              <FileText size={13} /> Operation preview
            </span>
            <span>{preview.ops.length} operation(s)</span>
          </div>
          <pre className="ms-code">
            {preview.error
              ? preview.error
              : JSON.stringify(preview.ops, null, 2)}
          </pre>
        </div>

        <div className="ms-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setStep(1)}
          >
            <ArrowLeft size={15} />
            Back
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleBuild()}
            disabled={isBuilding}
          >
            {isBuilding ? (
              <RefreshCw size={15} className="ms-spin" />
            ) : (
              <SignatureIcon size={15} />
            )}
            {isBuilding
              ? "Building…"
              : transaction
                ? "Rebuild & continue"
                : "Build transaction & continue"}
          </button>
        </div>
      </section>

      <aside className="page-stack">
        <div className="glass-card ms-side-card">
          <h3>
            <ShieldCheck size={16} />
            Compose safely
          </h3>
          <ul className="ms-notes">
            <li>The transaction is frozen once it is built.</li>
            <li>
              Changing any field after collecting signatures requires a rebuild
              and new signatures.
            </li>
            <li>
              The expiry is anchored to the chain's head block, not this
              computer's clock.
            </li>
            <li>Use Advanced only when you know the exact operation shape.</li>
          </ul>
        </div>
        <div className="glass-card ms-side-card">
          <h3>
            <Link2 size={16} />
            Shared digest
          </h3>
          <p className="ms-muted">
            Signatures are bound to one transaction digest. A signature copied
            from a different request cannot be counted.
          </p>
          {fingerprint && (
            <code className="ms-fingerprint">{fingerprint.slice(0, 32)}…</code>
          )}
        </div>
      </aside>
    </div>
  );

  const renderStepThree = () => {
    if (!transaction) return null;
    return (
      <div className="ms-layout">
        <section className="glass-card ms-card">
          <header className="ms-card-head">
            <span className="ms-card-step">03</span>
            <div>
              <h3>Collect signatures</h3>
              <p>
                Each signature is recovered and matched to the authority before
                it counts.
              </p>
            </div>
            <div className={`ms-countdown ${expired ? "expired" : ""}`}>
              {expired ? <CircleAlert size={14} /> : <Timer size={14} />}
              {expired ? "Expired" : formatRemaining(remaining)}
            </div>
          </header>

          <div className="ms-tx-strip">
            <div>
              <span>Account</span>
              <strong>@{targetAccount}</strong>
            </div>
            <div>
              <span>Authority</span>
              <strong className="ms-capitalize">{role}</strong>
            </div>
            <div>
              <span>Weight</span>
              <strong>
                {summary?.collected ?? 0} / {summary?.threshold ?? 0}
              </strong>
            </div>
            <div>
              <span>Signatures</span>
              <strong>{prepared.valid.length}</strong>
            </div>
            <div>
              <span>Fingerprint</span>
              <strong className="ms-mono">{fingerprint.slice(0, 12)}…</strong>
            </div>
          </div>

          <div className="ms-progress">
            <div
              className={`ms-progress-fill ${summary?.ready ? "ready" : ""}`}
              style={{ width: `${collectedPct}%` }}
            />
            <div
              className="ms-progress-marker"
              style={{ left: `${thresholdPct}%` }}
              title={`Threshold: ${threshold} weight`}
            />
          </div>
          <div className="ms-progress-labels">
            <span>
              {summary?.ready
                ? "Threshold met — ready to broadcast"
                : `${Math.max(0, (summary?.threshold ?? 0) - (summary?.collected ?? 0))} more weight required`}
            </span>
            <span>
              {summary?.collected ?? 0} / {summary?.threshold ?? 0} weight
            </span>
          </div>

          <div className="ms-signers">
            {(summary?.slots ?? []).map((slot) => (
              <div
                className={`ms-slot ${slot.signed ? "signed" : ""}`}
                key={slot.id}
              >
                <span className="ms-slot-icon">
                  {slot.signed ? (
                    <Check size={14} />
                  ) : slot.kind === "key" ? (
                    <KeyRound size={14} />
                  ) : (
                    <UserRoundCheck size={14} />
                  )}
                </span>
                <div className="ms-slot-copy">
                  <strong>
                    {slot.kind === "key"
                      ? shortenKey(slot.value)
                      : `@${slot.value}`}
                  </strong>
                  <span>
                    {slot.signed
                      ? `Signed${slot.signer ? ` by @${slot.signer}` : ""}`
                      : slot.kind === "key"
                        ? "Public key · waiting"
                        : "Account authority · waiting"}
                  </span>
                </div>
                <span className={`ms-slot-weight ${slot.signed ? "ok" : ""}`}>
                  {slot.weight} weight
                </span>
                {slot.signed && <BadgeCheck size={15} className="ms-signed-icon" />}
              </div>
            ))}
          </div>

          {summary && summary.unrecognized.length > 0 && (
            <div className="inline-alert warning">
              <TriangleAlert size={14} />
              <span>
                {summary.unrecognized.length} valid signature(s) do not match
                this authority and will not count.
              </span>
            </div>
          )}

          {prepared.invalid.length > 0 && (
            <div className="inline-alert danger">
              <CircleAlert size={14} />
              <span>
                {prepared.invalid.length} signature(s) could not be verified and
                were ignored.
              </span>
            </div>
          )}

          <div className="ms-sign-panel">
            <div className="ms-sign-panel-head">
              <h4>
                <SignatureIcon size={16} />
                Add a signature
              </h4>
              <span className="ms-muted">
                Keys never leave this device.
              </span>
            </div>

            {canSignLocally ? (
              <button
                type="button"
                className="btn btn-primary ms-sign-local"
                onClick={handleSignLocal}
                disabled={isSigning || expired}
              >
                {isSigning ? (
                  <RefreshCw size={15} className="ms-spin" />
                ) : (
                  <KeyRound size={15} />
                )}
                {isSigning ? "Signing…" : `Sign as @${accountName}`}
              </button>
            ) : (
              <div className="ms-empty">
                <KeyRound size={15} />
                <span>
                  {expired
                    ? "This transaction has expired. Rebuild it before signing."
                    : localPublicKey
                      ? "Your loaded key does not match an unsigned authority slot for this role."
                      : `No ${role} key is loaded for @${accountName}. Import it or paste a signature from a co-signer.`}
                </span>
              </div>
            )}

            <div className="ms-paste">
              <label>Paste a signature or signed request</label>
              <textarea
                className="form-control ms-textarea ms-textarea-code"
                rows={4}
                value={signatureInput}
                onChange={(event) => setSignatureInput(event.target.value)}
                placeholder="130-character signature, signature array, or a steemvault-multisig request package"
                spellCheck={false}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleAddSignature}
                disabled={!signatureInput.trim()}
              >
                <ClipboardPaste size={15} />
                Verify & add
              </button>
            </div>
          </div>

          <div className="ms-actions ms-actions-wrap">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setStep(2)}
            >
              <ArrowLeft size={15} />
              Back
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void handleCopyPackage()}
              disabled={!packageJson}
            >
              <Copy size={15} />
              Copy package
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={handleDownloadPackage}
              disabled={!packageJson}
            >
              <Download size={15} />
              Download
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setStep(4)}
              disabled={!summary?.ready || expired}
            >
              Review & broadcast
              <ArrowRight size={15} />
            </button>
          </div>
        </section>

        <aside className="page-stack">
          <div className="glass-card ms-side-card">
            <h3>
              <Share2 size={16} />
              Relay to co-signers
            </h3>
            <p className="ms-muted">
              Send the request package. A co-signer opens MultiSig, pastes it,
              signs with their key, and sends the updated package back.
            </p>
            <pre className="ms-code ms-code-small">
              {packageJson
                ? `${packageJson.slice(0, 700)}${packageJson.length > 700 ? "\n…" : ""}`
                : "Build a transaction to create the request package."}
            </pre>
          </div>

          <div className="glass-card ms-side-card">
            <h3>
              <SignatureIcon size={16} />
              Collected signatures
            </h3>
            {prepared.valid.length === 0 ? (
              <p className="ms-muted">No verified signatures yet.</p>
            ) : (
              <div className="ms-signature-list">
                {prepared.valid.map((item) => (
                  <div className="ms-signature-row" key={item.signature}>
                    <div>
                      <strong>
                        {item.signer ? `@${item.signer}` : shortenKey(item.publicKey)}
                      </strong>
                      <code>{shortenKey(item.publicKey)}</code>
                    </div>
                    <button
                      type="button"
                      className="ms-icon-btn"
                      onClick={() => removeSignature(item.signature)}
                      title="Remove signature"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="glass-card ms-side-card">
            <h3>
              <Info size={16} />
              Why weight matters
            </h3>
            <p className="ms-muted">
              A signature only counts when it recovers a key listed in the
              authority, or a key belonging to an account authority. Duplicate
              signatures are ignored.
            </p>
          </div>
        </aside>
      </div>
    );
  };

  const renderStepFour = () => {
    if (!transaction) return null;

    if (broadcastResult) {
      return (
        <div className="ms-success glass-card">
          <span className="ms-success-icon">
            <CircleCheck size={30} />
          </span>
          <h2>Multisig transaction broadcast</h2>
          <p>
            The authority threshold was met and the transaction was accepted by
            the network for @{targetAccount}.
          </p>
          <div className="ms-success-id">
            <span>Transaction ID</span>
            <code>{broadcastResult.id || "Accepted by the node"}</code>
          </div>
          <div className="ms-success-meta">
            <span>
              {prepared.valid.length} signatures · {summary?.collected ?? 0} /{" "}
              {summary?.threshold ?? 0} weight
            </span>
            <span>
              {transaction.operations.length} operation
              {transaction.operations.length === 1 ? "" : "s"}
            </span>
          </div>
          <div className="ms-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => onNavigate("dashboard")}
            >
              Back to dashboard
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleNewRequest}
            >
              <RotateCcw size={15} />
              Start a new request
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="ms-layout">
        <section className="glass-card ms-card">
          <header className="ms-card-head">
            <span className="ms-card-step">04</span>
            <div>
              <h3>Final review & broadcast</h3>
              <p>
                Confirm the authority weight and every operation before the
                transaction leaves this device.
              </p>
            </div>
            <div className={`ms-countdown ${expired ? "expired" : ""}`}>
              {expired ? <CircleAlert size={14} /> : <Timer size={14} />}
              {expired ? "Expired" : formatRemaining(remaining)}
            </div>
          </header>

          <div className="ms-review-grid">
            <div>
              <span>Account</span>
              <strong>@{targetAccount}</strong>
            </div>
            <div>
              <span>Authority</span>
              <strong className="ms-capitalize">{role}</strong>
            </div>
            <div>
              <span>Collected weight</span>
              <strong>
                {summary?.collected ?? 0} / {summary?.threshold ?? 0}
              </strong>
            </div>
            <div>
              <span>Signatures</span>
              <strong>{prepared.valid.length}</strong>
            </div>
            <div>
              <span>Operations</span>
              <strong>{transaction.operations.length}</strong>
            </div>
            <div>
              <span>Expires</span>
              <strong>
                {new Date(`${transaction.expiration}Z`).toLocaleTimeString()}
              </strong>
            </div>
          </div>

          <div className="ms-progress">
            <div
              className={`ms-progress-fill ${summary?.ready ? "ready" : ""}`}
              style={{ width: `${collectedPct}%` }}
            />
            <div
              className="ms-progress-marker"
              style={{ left: `${thresholdPct}%` }}
            />
          </div>

          <div className="ms-preview">
            <div className="ms-preview-head">
              <span>
                <FileText size={13} /> Signed operations
              </span>
              <span className="ms-mono">{fingerprint.slice(0, 20)}…</span>
            </div>
            <pre className="ms-code">
              {JSON.stringify(transaction.operations, null, 2)}
            </pre>
          </div>

          {!summary?.ready && (
            <div className="inline-alert warning">
              <TriangleAlert size={14} />
              <span>
                The collected signatures do not meet the authority threshold
                yet.
              </span>
            </div>
          )}

          {expired && (
            <div className="inline-alert danger">
              <CircleAlert size={14} />
              <span>
                This transaction expired. Go back, rebuild it, and collect fresh
                signatures.
              </span>
            </div>
          )}

          <div className="ms-actions">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setStep(3)}
            >
              <ArrowLeft size={15} />
              Back to signatures
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleBroadcast()}
              disabled={!summary?.ready || expired || isBroadcasting}
            >
              {isBroadcasting ? (
                <RefreshCw size={15} className="ms-spin" />
              ) : (
                <Send size={15} />
              )}
              {isBroadcasting ? "Broadcasting…" : "Broadcast transaction"}
            </button>
          </div>
        </section>

        <aside className="page-stack">
          <div className="glass-card ms-side-card">
            <h3>
              <ShieldCheck size={16} />
              Before you broadcast
            </h3>
            <ul className="ms-notes">
              <li>Every operation was reviewed by all required signers.</li>
              <li>The authority threshold is fully satisfied.</li>
              <li>The transaction has not expired.</li>
              <li>Broadcasting is irreversible on the Steem blockchain.</li>
            </ul>
          </div>
          <div className="glass-card ms-side-card">
            <h3>
              <SignatureIcon size={16} />
              Signers
            </h3>
            <div className="ms-signer-chips">
              {(summary?.signers ?? []).map((signer) => (
                <span className="ms-signer-chip" key={signer}>
                  <Check size={11} />
                  {/^[A-Z]{3}[1-9A-HJ-NP-Za-km-z]{40,}$/.test(signer) ? shortenKey(signer) : `@${signer}`}
                </span>
              ))}
              {(summary?.signers ?? []).length === 0 && (
                <p className="ms-muted">No signers matched.</p>
              )}
            </div>
          </div>
        </aside>
      </div>
    );
  };

  return (
    <div className="page-body multisig-page">
      <div className="ms-hero glass-card">
        <div className="ms-hero-main">
          <span className="ms-hero-icon">
            <UsersRound size={20} />
          </span>
          <div>
            <h2>Multi-signature room</h2>
            <p>
              One transaction, one clock, every required signature. Nothing is
              broadcast until the authority weight is met.
            </p>
          </div>
        </div>
        <div className="ms-hero-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setShowImport((value) => !value)}
          >
            <Upload size={14} />
            Open request
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleNewRequest}
          >
            <RotateCcw size={14} />
            New
          </button>
        </div>
      </div>

      {showImport && (
        <div className="glass-card ms-import">
          <div className="ms-import-head">
            <div>
              <h3>
                <ClipboardPaste size={16} />
                Open a multisig request
              </h3>
              <p>
                Paste a request package from a co-signer, or upload the JSON
                file they sent you.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={14} />
              Upload file
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="ms-file-input"
              onChange={(event) => void handleFile(event)}
            />
          </div>
          <textarea
            className="form-control ms-textarea ms-textarea-code"
            rows={5}
            value={requestInput}
            onChange={(event) => setRequestInput(event.target.value)}
            placeholder='{"app":"steemvault-multisig","version":1,...}'
            spellCheck={false}
          />
          <div className="ms-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleImportRequest}
              disabled={!requestInput.trim()}
            >
              <Upload size={15} />
              Load request
            </button>
          </div>
        </div>
      )}

      <div className="ms-stepper">
        {STEPS.map((item, index) => {
          const Icon = item.icon;
          const active = step === item.id;
          const done = step > item.id;
          return (
            <React.Fragment key={item.id}>
              <button
                type="button"
                className={`ms-step ${active ? "active" : ""} ${done ? "done" : ""}`}
                onClick={() => canOpenStep(item.id) && setStep(item.id)}
                disabled={!canOpenStep(item.id)}
              >
                <span className="ms-step-index">
                  {done ? <Check size={13} /> : <Icon size={14} />}
                </span>
                <span className="ms-step-text">
                  <strong>
                    {item.id}. {item.label}
                  </strong>
                  <small>{item.hint}</small>
                </span>
              </button>
              {index < STEPS.length - 1 && (
                <span className={`ms-step-line ${done ? "done" : ""}`} />
              )}
            </React.Fragment>
          );
        })}
      </div>

      {notice && (
        <div className="inline-alert success ms-alert">
          <CircleCheck size={14} />
          <span>{notice}</span>
        </div>
      )}
      {error && (
        <div className="inline-alert danger ms-alert">
          <CircleAlert size={14} />
          <span>{error}</span>
        </div>
      )}

      {step === 1 && renderStepOne()}
      {step === 2 && renderStepTwo()}
      {step === 3 && renderStepThree()}
      {step === 4 && renderStepFour()}
    </div>
  );
};
