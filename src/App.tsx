import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Client } from "./lib/steemClient";
import {
  AccountData,
  BroadcastFn,
  ConfirmationOptions,
  KeyRole,
  MedianPrice,
  NotificationItem,
  SavedAccount,
  TransactionLog,
} from "./types";
import {
  fetchAccount,
  fetchMedianPrice,
  fetchVestingRatio,
  verifyPublicKey,
} from "./lib/steem";
import { vault } from "./lib/vault";
import { clearAvatarCache } from "./lib/avatars";
import {
  isMobilePlatform,
  listenForOsLock,
  type OsLockReason,
} from "./lib/osLock";
import {
  getCachedTokenPrices,
  getTokenPrices,
  TokenPrices,
} from "./lib/prices";
import { normalizeNodeUrl } from "./lib/validation";
import { isTestnetNode, setNetworkNode } from "./lib/network";
import {
  AppPreferences,
  backgroundLockGraceMs,
  getAutoLockMinutes,
  getPreferences,
  savePreferences,
  setAutoLockMinutes,
} from "./utils/preferences";
import "./App.css";

// Component imports
import { Sidebar } from "./components/Sidebar";
import { Topbar } from "./components/Topbar";
import { Toast } from "./components/Toast";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { BalancePrivacyProvider } from "./components/PrivateAmount";

// View imports
import { AppLock } from "./views/AppLock";
import { Login } from "./views/Login";
import { Dashboard } from "./views/Dashboard";
import { Transfers } from "./views/Transfers";
import { PowerManagement } from "./views/PowerManagement";
import { Account } from "./views/Account";
import type { AccountTab } from "./views/Account";
import { Governance } from "./views/Governance";
import type { GovernanceTab } from "./views/Governance";
import { Custom } from "./views/Custom";
import { MultiSig } from "./views/MultiSig";
import { Settings } from "./views/Settings";

const DEFAULT_NODE = "https://api.steemit.com";
const NODE_KEY = "steem_node";
const ACCOUNT_META_KEY = "steem_vault_accounts";
const ACTIVE_ACCOUNT_KEY = "steem_account";

function getActiveAccountName(): string {
  try {
    return (
      localStorage.getItem(ACTIVE_ACCOUNT_KEY) ||
      sessionStorage.getItem(ACTIVE_ACCOUNT_KEY) ||
      ""
    ).toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Remove every wallet-owned browser-storage entry.
 *
 * The vault only owns a few `steem_*` keys, but drafts, history, preferences,
 * node selection and price caches share the namespace. A destructive wipe must
 * clear all of them, not just the encrypted vault blobs.
 */
function clearAppStorage(): void {
  const isAppKey = (key: string) =>
    key.startsWith("steem_") || key.startsWith("steem-");

  for (const storage of [localStorage, sessionStorage]) {
    try {
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (key && isAppKey(key)) keys.push(key);
      }
      keys.forEach((key) => storage.removeItem(key));
    } catch {
      // Ignore storage errors during a destructive reset.
    }
  }
}

function loadSavedAccounts(): SavedAccount[] {
  try {
    const raw = localStorage.getItem(ACCOUNT_META_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const accounts: SavedAccount[] = [];
    for (const item of parsed) {
      const username =
        typeof item === "string"
          ? item.toLowerCase().trim()
          : String(item?.username ?? "").toLowerCase().trim();
      if (!username || seen.has(username)) continue;
      seen.add(username);
      accounts.push({
        username,
        hasKeys: Boolean(item?.hasKeys),
      });
    }
    return accounts.sort((a, b) => a.username.localeCompare(b.username));
  } catch {
    return [];
  }
}

function persistSavedAccounts(accounts: SavedAccount[]): void {
  try {
    localStorage.setItem(ACCOUNT_META_KEY, JSON.stringify(accounts));
  } catch {
    // Metadata persistence is best-effort.
  }
}

function App() {
  // Vault / lock state
  const [isVaultUnlocked, setIsVaultUnlocked] = useState(() =>
    vault.isUnlocked(),
  );
  const [isSetupMode, setIsSetupMode] = useState(() => !vault.isInitialized());

  // Session state
  const [accountName, setAccountName] = useState("");
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  // Prefills the account field of the native "paste keys" prompt.
  const [pasteKeyAccount, setPasteKeyAccount] = useState("");

  // Network state
  const [currentNode, setCurrentNode] = useState(() => {
    try {
      return normalizeNodeUrl(localStorage.getItem(NODE_KEY) || DEFAULT_NODE);
    } catch {
      return DEFAULT_NODE;
    }
  });
  const [nodeTrusted, setNodeTrusted] = useState(false);
  const [testnetEnabled, setTestnetEnabled] = useState(false);
  const [client, setClient] = useState(
    () => new Client(currentNode, { timeout: 20_000 }),
  );
  const [accountData, setAccountData] = useState<AccountData | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [vestingRatio, setVestingRatio] = useState<number | null>(null);
  const [medianPrice, setMedianPrice] = useState<MedianPrice | null>(null);
  const [prices, setPrices] = useState<TokenPrices | null>(() =>
    getCachedTokenPrices(),
  );

  // UI state
  const [activeTab, setActiveTab] = useState("dashboard");
  const [accountTab, setAccountTab] = useState<AccountTab>("authorities");
  const [governanceTab, setGovernanceTab] =
    useState<GovernanceTab>("witnesses");
  const [preferences, setPreferences] = useState<AppPreferences>(() =>
    getPreferences(),
  );
  const [systemTheme, setSystemTheme] = useState<"dark" | "light">(() =>
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark",
  );
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [logs, setLogs] = useState<TransactionLog[]>([]);
  const [savedAccounts, setSavedAccounts] = useState<SavedAccount[]>(() =>
    loadSavedAccounts(),
  );
  const [autoLockMinutes, setAutoLockMinutesState] = useState(() =>
    getAutoLockMinutes(),
  );
  const [keyStatusRevision, setKeyStatusRevision] = useState(0);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    options: ConfirmationOptions;
    resolve: (approved: boolean) => void;
  } | null>(null);

  const resolvedTheme =
    preferences.theme === "system" ? systemTheme : preferences.theme;

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  const updatePreferences = useCallback((patch: Partial<AppPreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }));
  }, []);

  const showNotification = useCallback(
    (type: "success" | "error" | "info", message: string) => {
      const id = Math.random().toString(36).substring(2, 9).toUpperCase();
      setNotifications((prev) => [...prev, { id, type, message }]);
      window.setTimeout(() => {
        setNotifications((prev) => prev.filter((item) => item.id !== id));
      }, 5000);
    },
    [],
  );

  const requestConfirmation = useCallback(
    (options: ConfirmationOptions) =>
      new Promise<boolean>((resolve) => {
        setPendingConfirm({ options, resolve });
      }),
    [],
  );

  const mergeSavedAccounts = useCallback((vaultNames: string[]) => {
    setSavedAccounts((prev) => {
      const map = new Map<string, SavedAccount>();
      for (const account of prev) {
        map.set(account.username, { ...account, hasKeys: false });
      }
      for (const name of vaultNames) {
        map.set(name, {
          username: name,
          hasKeys: vault.hasAnySigningKey(name),
        });
      }
      const list = Array.from(map.values()).sort((a, b) =>
        a.username.localeCompare(b.username),
      );
      persistSavedAccounts(list);
      return list;
    });
  }, []);

  const activateAccount = useCallback(
    (username: string, remember: boolean) => {
      const lower = username.toLowerCase().trim();
      setAccountName(lower);
      setIsLoggedIn(true);
      setActiveTab("dashboard");
      setKeyStatusRevision((value) => value + 1);
      try {
        if (remember) {
          localStorage.setItem(ACTIVE_ACCOUNT_KEY, lower);
          sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
        } else {
          sessionStorage.setItem(ACTIVE_ACCOUNT_KEY, lower);
          localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
        }
      } catch {
        // Session persistence is best-effort.
      }
    },
    [],
  );

  const handleLockNow = useCallback(() => {
    vault.lock();
    clearAvatarCache();
    setIsVaultUnlocked(false);
    setIsLoggedIn(false);
    setAccountData(null);
    setActiveTab("dashboard");
    setPendingConfirm(null);
    setMobileNavOpen(false);
    setKeyStatusRevision((value) => value + 1);
  }, []);

  // The OS locked its session or the machine slept: wipe the in-memory keys
  // immediately, even if the idle timer has not expired yet.
  const handleOsLock = useCallback(
    (reason: OsLockReason) => {
      if (!isVaultUnlocked) return;
      handleLockNow();
      showNotification(
        "info",
        reason === "suspend"
          ? "Wallet locked because the system went to sleep."
          : reason === "resume" || reason === "sleep-gap"
            ? "Wallet locked after the system woke up."
            : "Wallet locked because the operating system session locked.",
      );
    },
    [handleLockNow, isVaultUnlocked, showNotification],
  );

  // Mobile OSes may throttle or freeze JS timers when the app is backgrounded,
  // so the idle timer alone cannot protect a hidden app. Follow the user's
  // background policy instead: lock at once, stay unlocked for a grace period,
  // or lock only when the device itself locks (screen-off broadcast).
  useEffect(() => {
    if (!isMobilePlatform()) return;
    const policy = preferences.backgroundLock;
    let hiddenAt = 0;

    const lockWithNotice = (message: string) => {
      handleLockNow();
      showNotification("info", message);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        if (isVaultUnlocked && policy === "immediate") handleLockNow();
        return;
      }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;

      // Ask Rust whether the screen turned off while we were gone. The flag is
      // consumed on every resume so it cannot linger for a later policy.
      void invoke<boolean>("device_screen_lock_seen")
        .then((locked) => {
          if (locked && policy === "device" && isVaultUnlocked) {
            lockWithNotice("Wallet locked because the device locked.");
          }
        })
        .catch(() => undefined);

      if (!isVaultUnlocked) return;
      const grace = backgroundLockGraceMs(policy);
      if (grace !== null && away >= grace) {
        lockWithNotice("Wallet locked while it was in the background.");
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [
    preferences.backgroundLock,
    isVaultUnlocked,
    handleLockNow,
    showNotification,
  ]);

  const applyUnlockedAccounts = (names: string[]) => {
    setIsVaultUnlocked(true);
    setIsSetupMode(false);
    mergeSavedAccounts(names);

    const lastActive = getActiveAccountName();
    const target = names.includes(lastActive) ? lastActive : names[0];
    if (target) {
      activateAccount(target, true);
    } else {
      setAccountName("");
      setIsLoggedIn(false);
    }
  };

  const handleUnlock = async () => {
    const names = await vault.unlockWithPrompt();
    applyUnlockedAccounts(names);
    showNotification("success", "Wallet unlocked successfully.");
  };

  const handleRecoveryUnlock = async (recoveryCode: string) => {
    const names = await vault.unlockWithRecovery(recoveryCode);
    applyUnlockedAccounts(names);
    showNotification(
      "success",
      "Wallet recovered. Set up a new security key or device unlock, or remove the requirement in Settings.",
    );
  };

  const handleSetup = async () => {
    await vault.setupWithPrompt();
    setIsVaultUnlocked(true);
    setIsSetupMode(false);
    setSavedAccounts([]);
    persistSavedAccounts([]);
    setIsLoggedIn(false);
    showNotification("success", "Master password created. Import your first account.");
  };

  const handleResetWallet = async () => {
    try {
      await vault.wipe();
    } catch (err) {
      showNotification(
        "error",
        (err as Error).message || "Wallet reset was cancelled.",
      );
      return;
    }
    clearAvatarCache();
    clearAppStorage();

    setIsVaultUnlocked(false);
    setIsSetupMode(true);
    setIsLoggedIn(false);
    setAccountName("");
    setAccountData(null);
    setSavedAccounts([]);
    setLogs([]);
    setActiveTab("dashboard");
    setKeyStatusRevision((value) => value + 1);
    showNotification("info", "Steem Vault has been completely wiped and reset.");
  };

  const handleImportFile = async (rememberMe: boolean) => {
    const username = await vault.importAccountFile(currentNode);
    mergeSavedAccounts(vault.getAccountNames());
    activateAccount(username, rememberMe);
    showNotification("success", `Imported and unlocked @${username}.`);
  };

  const handleImportKeychain = async (
    keychainPassword: string,
    rememberMe: boolean,
  ) => {
    const result = await vault.importKeychainFile(currentNode, keychainPassword);
    mergeSavedAccounts(vault.getAccountNames());
    const first = result.accounts[0]?.username;
    if (first) activateAccount(first, rememberMe);
    showNotification(
      "success",
      `Imported ${result.accounts.length} account(s) from SteemKeychain.${
        result.skipped.length > 0
          ? ` ${result.skipped.length} key(s) were skipped.`
          : ""
      }`,
    );
  };

  const handleImportPastedKeys = async (rememberMe: boolean) => {
    const result = await vault.importPastedKeys(currentNode, pasteKeyAccount);
    mergeSavedAccounts(vault.getAccountNames());
    activateAccount(result.username, rememberMe);
    showNotification(
      "success",
      `Saved ${result.roles.join(", ")} key(s) for @${result.username}.${
        result.skipped.length > 0
          ? ` ${result.skipped.length} key(s) were skipped.`
          : ""
      }`,
    );
  };

  const handleSwitchAccount = (username: string) => {
    const lower = username.toLowerCase().trim();
    if (!vault.hasAnySigningKey(lower)) {
      setAccountName(lower);
      setPasteKeyAccount(lower);
      setIsLoggedIn(false);
      setAccountData(null);
      showNotification(
        "info",
        `Import the private keys for @${lower} to use this account.`,
      );
      return;
    }
    activateAccount(lower, true);
    showNotification("success", `Switched to @${lower}.`);
  };

  const handleDeleteAccount = async (username: string) => {
    const lower = username.toLowerCase().trim();
    const accepted = await requestConfirmation({
      title: `Remove @${lower} from this device?`,
      description:
        "This permanently deletes the encrypted private keys for this account. Make sure you have an offline backup before continuing.",
      details: [{ label: "Account", value: `@${lower}` }],
      danger: true,
      requirePassword: true,
      confirmLabel: "Remove Account",
    });
    if (!accepted) return;

    try {
      await vault.removeAccount(lower);
      setSavedAccounts((prev) => {
        const list = prev.filter((account) => account.username !== lower);
        persistSavedAccounts(list);
        return list;
      });
      setKeyStatusRevision((value) => value + 1);
      if (accountName === lower) {
        setAccountName("");
        setIsLoggedIn(false);
        setAccountData(null);
        setActiveTab("dashboard");
      }
      showNotification("info", `Removed @${lower} from the vault.`);
    } catch (err) {
      showNotification(
        "error",
        `Failed to remove account: ${(err as Error).message}`,
      );
    }
  };

  const handleAddAccount = () => {
    setPasteKeyAccount(accountName);
    setAccountName("");
    setAccountData(null);
    setIsLoggedIn(false);
    showNotification("info", "Import a new Steem account.");
  };

  const handleCancelAddAccount = () => {
    const fallback =
      getActiveAccountName() || savedAccounts[0]?.username || "";
    if (fallback && vault.hasAnySigningKey(fallback)) {
      activateAccount(fallback, true);
    }
  };

  const handleAutoLockChange = (minutes: number) => {
    setAutoLockMinutes(minutes);
    setAutoLockMinutesState(minutes);
    showNotification("info", `Auto-lock set to ${minutes} minute${minutes === 1 ? "" : "s"}.`);
  };

  // Persist preference changes.
  useEffect(() => {
    savePreferences(preferences);
  }, [preferences]);

  // Follow the operating system theme when "system" is selected.
  useEffect(() => {
    if (preferences.theme !== "system") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => setSystemTheme(media.matches ? "light" : "dark");
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preferences.theme]);

  // Apply appearance preferences.
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.setAttribute(
      "data-reduce-motion",
      String(preferences.reduceMotion),
    );
  }, [resolvedTheme, preferences.reduceMotion]);

  // Rebuild the client when the node changes
  useEffect(() => {
    setClient(new Client(currentNode, { timeout: 20_000 }));
    setNetworkNode(currentNode);
    try {
      localStorage.setItem(NODE_KEY, currentNode);
    } catch {
      // Ignore.
    }
  }, [currentNode]);

  // Testnet visibility comes from the native side so the webview and the Rust
  // node allowlist always agree.
  useEffect(() => {
    let cancelled = false;
    void invoke<boolean>("steem_testnet_enabled")
      .then((enabled) => {
        if (!cancelled) setTestnetEnabled(enabled);
      })
      .catch(() => {
        // Older backend: testnet stays hidden.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A custom node must be trusted once in a native dialog. Built-in nodes pass
  // immediately. If the user declines, fall back to the default node.
  useEffect(() => {
    let cancelled = false;
    setNodeTrusted(false);
    void invoke<boolean>("steem_set_node", { nodeUrl: currentNode })
      .then((trusted) => {
        if (cancelled) return;
        if (trusted) {
          setNodeTrusted(true);
        } else if (currentNode !== DEFAULT_NODE) {
          setCurrentNode(DEFAULT_NODE);
        }
      })
      .catch(() => {
        if (cancelled) return;
        if (currentNode !== DEFAULT_NODE) {
          setCurrentNode(DEFAULT_NODE);
        } else {
          setNodeTrusted(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentNode]);

  const fetchAccountData = useCallback(async () => {
    if (!accountName) return;
    setIsRefreshing(true);
    try {
      const account = await fetchAccount(client, accountName);
      if (account) {
        setAccountData(account);
      } else {
        setAccountData(null);
        showNotification(
          "error",
          `Account @${accountName} was not found on this node.`,
        );
      }
    } catch (err) {
      showNotification(
        "error",
        `Failed to load account data: ${(err as Error).message}`,
      );
    } finally {
      setIsRefreshing(false);
    }
  }, [client, accountName, showNotification]);

  const fetchChainMetrics = useCallback(async () => {
    try {
      const { ratio } = await fetchVestingRatio(client);
      setVestingRatio(ratio);
    } catch (err) {
      console.warn("Failed to fetch vesting ratio:", err);
    }

    try {
      setMedianPrice(await fetchMedianPrice(client));
    } catch (err) {
      console.warn("Failed to fetch median price:", err);
    }
  }, [client]);

  const fetchPrices = useCallback(async (force = false) => {
    const next = await getTokenPrices(force);
    if (next) setPrices(next);
  }, []);

  // Manual refresh: drop the session avatar cache first so avatars are
  // re-resolved from the network, then reload account, chain and price data.
  const handleRefresh = useCallback(async () => {
    clearAvatarCache();
    await Promise.all([fetchAccountData(), fetchChainMetrics(), fetchPrices(true)]);
  }, [fetchAccountData, fetchChainMetrics, fetchPrices]);

  // Load account data when a session becomes active and the node is trusted.
  useEffect(() => {
    if (isLoggedIn && accountName && nodeTrusted) {
      fetchAccountData();
      fetchChainMetrics();
    }
  }, [
    isLoggedIn,
    accountName,
    currentNode,
    nodeTrusted,
    fetchAccountData,
    fetchChainMetrics,
  ]);

  // Refresh chain metrics periodically
  useEffect(() => {
    if (!isLoggedIn || !nodeTrusted) return;
    const id = window.setInterval(fetchChainMetrics, 5 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [isLoggedIn, nodeTrusted, fetchChainMetrics]);

  // Refresh cached CoinGecko prices periodically. The cache itself prevents
  // more than one network request per five minutes.
  useEffect(() => {
    if (!isLoggedIn) return;
    void fetchPrices();
    const id = window.setInterval(() => void fetchPrices(), 5 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [isLoggedIn, fetchPrices]);

  // Lock when the operating system session locks or the machine sleeps,
  // independently of the idle timer.
  useEffect(() => {
    if (!isVaultUnlocked) return;
    // Mobile lock behaviour follows the background policy (including the
    // Android screen-off broadcast), not the desktop wall-clock sleep check.
    if (isMobilePlatform()) return;
    return listenForOsLock(handleOsLock);
  }, [isVaultUnlocked, handleOsLock]);

  // Idle auto-lock. This must follow the unlocked vault, not the logged-in
  // account: adding/removing an account leaves the vault unlocked while no
  // account is active, and that state still holds every decrypted key.
  useEffect(() => {
    if (!isVaultUnlocked) return;

    let timer = 0;
    const resetTimer = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () => handleLockNow(),
        Math.max(1, autoLockMinutes) * 60_000,
      );
    };

    const events: (keyof WindowEventMap)[] = [
      "mousemove",
      "mousedown",
      "keydown",
      "touchstart",
      "scroll",
    ];
    events.forEach((event) =>
      window.addEventListener(event, resetTimer, { passive: true }),
    );

    // On mobile the background policy owns the hidden window. Pause the idle
    // timer so it cannot fire behind the lock screen, then restart it with a
    // full window when the user comes back within the grace period.
    const mobile = isMobilePlatform();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") resetTimer();
      else window.clearTimeout(timer);
    };
    if (mobile) {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    resetTimer();

    return () => {
      window.clearTimeout(timer);
      events.forEach((event) =>
        window.removeEventListener(event, resetTimer),
      );
      if (mobile) {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [isVaultUnlocked, autoLockMinutes, handleLockNow]);

  const [keyStatus, setKeyStatus] = useState<Record<KeyRole, boolean>>({
    owner: false,
    active: false,
    posting: false,
    memo: false,
  });

  useEffect(() => {
    let cancelled = false;
    const presence = accountName
      ? vault.getKeyStatus(accountName)
      : { owner: false, active: false, posting: false, memo: false };

    if (!accountData) {
      setKeyStatus(presence);
      return () => {
        cancelled = true;
      };
    }

    setKeyStatus(presence);
    void (async () => {
      const roles: KeyRole[] = ["owner", "active", "posting", "memo"];
      const results = await Promise.all(
        roles.map(async (role) => {
          if (!presence[role]) return [role, false] as const;
          try {
            const publicKey = await vault.publicKey(accountName, role);
            return [role, verifyPublicKey(publicKey, role, accountData)] as const;
          } catch {
            return [role, false] as const;
          }
        }),
      );
      if (!cancelled) {
        setKeyStatus(Object.fromEntries(results) as Record<KeyRole, boolean>);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [accountName, accountData, keyStatusRevision]);

  const handleBroadcast: BroadcastFn = useCallback(
    async (buildOperations, successMsg, options) => {
      if (options?.confirm) {
        const accepted = await requestConfirmation(options.confirm);
        if (!accepted) {
          throw new Error("Transaction cancelled.");
        }
      }

      const preferredRole: KeyRole = options?.role ?? "active";
      const candidateRoles: KeyRole[] = [
        preferredRole,
        ...(options?.fallbackRoles ?? []),
      ];
      const logId = Math.random().toString(36).substring(2, 9).toUpperCase();
      const newLog: TransactionLog = {
        id: logId,
        timestamp: new Date(),
        type: activeTab.toUpperCase(),
        details: "Broadcasting transaction to the Steem network…",
        status: "pending",
      };
      setLogs((prev) => [newLog, ...prev]);

      try {
        const role = candidateRoles.find((candidate) =>
          vault.hasKey(accountName, candidate),
        );
        if (!role) {
          const label = candidateRoles.join(" or ");
          throw new Error(
            `The ${label} private key is not loaded for @${accountName}. Re-import the account with one of these keys to continue.`,
          );
        }

        const operations = await buildOperations();
        if (!operations.length) {
          throw new Error("There are no operations to broadcast.");
        }

        await vault.buildSignBroadcast(
          client.nodeUrl,
          accountName,
          role,
          operations,
        );

        setLogs((prev) =>
          prev.map((log) =>
            log.id === logId
              ? { ...log, status: "success", details: successMsg }
              : log,
          ),
        );
        showNotification("success", successMsg);
        await fetchAccountData();
      } catch (err) {
        const errMsg = (err as Error).message;
        setLogs((prev) =>
          prev.map((log) =>
            log.id === logId
              ? { ...log, status: "failed", details: `Failed: ${errMsg}` }
              : log,
          ),
        );
        showNotification("error", `Transaction failed: ${errMsg}`);
        throw err;
      }
    },
    [
      accountName,
      activeTab,
      client,
      fetchAccountData,
      requestConfirmation,
      showNotification,
    ],
  );

  const handleBroadcastSigned = useCallback(
    async (signed: any, successMsg: string) => {
      const logId = Math.random().toString(36).substring(2, 9).toUpperCase();
      const newLog: TransactionLog = {
        id: logId,
        timestamp: new Date(),
        type: "MULTISIG",
        details: "Broadcasting a fully signed multisig transaction…",
        status: "pending",
      };
      setLogs((prev) => [newLog, ...prev]);

      try {
        const result = await client.broadcast.send(signed);
        setLogs((prev) =>
          prev.map((log) =>
            log.id === logId
              ? { ...log, status: "success", details: successMsg }
              : log,
          ),
        );
        showNotification("success", successMsg);
        await fetchAccountData();
        return result;
      } catch (err) {
        const errMsg = (err as Error).message;
        setLogs((prev) =>
          prev.map((log) =>
            log.id === logId
              ? { ...log, status: "failed", details: `Failed: ${errMsg}` }
              : log,
          ),
        );
        showNotification("error", `Broadcast failed: ${errMsg}`);
        throw err;
      }
    },
    [client, fetchAccountData, showNotification],
  );

  const pageTitle = useMemo(() => {
    switch (activeTab) {
      case "dashboard":
        return "Account Overview";
      case "transfers":
        return "Token Transfer & Savings";
      case "power":
        return "Power & Delegations";
      case "account":
        return "Account Security";
      case "governance":
        return "Governance";
      case "custom":
        return "Custom Operations";
      case "multisig":
        return "Multi-Signature";
      case "settings":
        return "Settings";
      default:
        return "Steem Vault";
    }
  }, [activeTab]);

  // Sidebar destinations are top-level pages; legacy deep links from the
  // dashboard still resolve to the right sub-tab.
  const handleNavigate = useCallback((tab: string) => {
    switch (tab) {
      case "authorities":
        setAccountTab("authorities");
        setActiveTab("account");
        break;
      case "recovery":
        setAccountTab("recovery");
        setActiveTab("account");
        break;
      case "witnesses":
        setGovernanceTab("witnesses");
        setActiveTab("governance");
        break;
      case "proposals":
        setGovernanceTab("proposals");
        setActiveTab("governance");
        break;
      default:
        setActiveTab(tab);
    }
  }, []);

  const renderActiveView = () => {
    switch (activeTab) {
      case "dashboard":
        return (
          <Dashboard
            accountData={accountData}
            keyStatus={keyStatus}
            logs={logs}
            onNavigate={handleNavigate}
            onBroadcast={handleBroadcast}
            client={client}
            accountName={accountName}
            vestingRatio={vestingRatio}
            medianPrice={medianPrice}
            prices={prices}
            autoLockMinutes={autoLockMinutes}
            numberFormat={preferences.numberFormat}
            currency={preferences.currency}
          />
        );
      case "transfers":
        return (
          <Transfers
            accountData={accountData}
            onBroadcast={handleBroadcast}
            client={client}
            accountName={accountName}
            numberFormat={preferences.numberFormat}
            currency={preferences.currency}
            prices={prices}
          />
        );
      case "power":
        return (
          <PowerManagement
            accountData={accountData}
            onBroadcast={handleBroadcast}
            client={client}
            accountName={accountName}
            vestingRatio={vestingRatio}
            numberFormat={preferences.numberFormat}
          />
        );
      case "account":
        return (
          <Account
            accountData={accountData}
            onBroadcast={handleBroadcast}
            client={client}
            accountName={accountName}
            keyStatus={keyStatus}
            tab={accountTab}
            onTabChange={setAccountTab}
          />
        );
      case "governance":
        return (
          <Governance
            onBroadcast={handleBroadcast}
            client={client}
            accountName={accountName}
            vestingRatio={vestingRatio}
            tab={governanceTab}
            onTabChange={setGovernanceTab}
          />
        );
      case "custom":
        return (
          <Custom
            accountData={accountData}
            accountName={accountName}
            onBroadcast={handleBroadcast}
            keyStatus={keyStatus}
          />
        );
      case "multisig":
        return (
          <MultiSig
            accountData={accountData}
            accountName={accountName}
            client={client}
            keyRevision={keyStatusRevision}
            onConfirm={requestConfirmation}
            onBroadcastSigned={handleBroadcastSigned}
            onNavigate={handleNavigate}
          />
        );
      case "settings":
        return (
          <Settings
            accountName={accountName}
            autoLockMinutes={autoLockMinutes}
            onAutoLockChange={handleAutoLockChange}
            onLockNow={handleLockNow}
            onWipe={handleResetWallet}
            onNotify={showNotification}
            preferences={preferences}
            onPreferencesChange={updatePreferences}
          />
        );
      default:
        return <div className="page-body">View not found.</div>;
    }
  };

  if (!isVaultUnlocked) {
    return (
      <AppLock
        onUnlock={handleUnlock}
        onRecoveryUnlock={handleRecoveryUnlock}
        onSetup={handleSetup}
        onReset={handleResetWallet}
        isSetupMode={isSetupMode}
      />
    );
  }

  if (!isLoggedIn) {
    return (
      <>
        <Login
          onImportFile={handleImportFile}
          onImportKeychain={handleImportKeychain}
          onImportPastedKeys={handleImportPastedKeys}
          onCancel={handleCancelAddAccount}
          hasSavedAccounts={savedAccounts.length > 0}
        />
        <Toast
          notifications={notifications}
          onClose={(id) =>
            setNotifications((prev) => prev.filter((item) => item.id !== id))
          }
        />
      </>
    );
  }

  return (
    <BalancePrivacyProvider hidden={preferences.hideBalances}>
      <div className="app-container">
        {mobileNavOpen && (
          <button
            type="button"
            className="sidebar-backdrop"
            aria-label="Close navigation"
            onClick={() => setMobileNavOpen(false)}
          />
        )}
        <Sidebar
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          accountName={accountName}
          accountData={accountData}
          theme={resolvedTheme}
          toggleTheme={() =>
            updatePreferences({
              theme: resolvedTheme === "dark" ? "light" : "dark",
            })
          }
          onLogout={handleLockNow}
          savedAccounts={savedAccounts}
          onSwitchAccount={handleSwitchAccount}
          onDeleteAccount={handleDeleteAccount}
          onAddAccount={handleAddAccount}
          mobileOpen={mobileNavOpen}
          onClose={() => setMobileNavOpen(false)}
        />
        <main className="main-content">
          <Topbar
            pageTitle={pageTitle}
            currentNode={currentNode}
            onChangeNode={setCurrentNode}
            onRefresh={handleRefresh}
            onLock={handleLockNow}
            isRefreshing={isRefreshing}
            hideBalances={preferences.hideBalances}
            onToggleHideBalances={() =>
              updatePreferences({ hideBalances: !preferences.hideBalances })
            }
            onOpenNav={() => setMobileNavOpen(true)}
            testnetEnabled={testnetEnabled}
          />
          {isTestnetNode(currentNode) && (
            <div className="testnet-banner" role="status">
              Testnet — balances use TESTS/TBD and have no real value. Switch
              back to a mainnet node to use real funds.
            </div>
          )}
          <div className="content-area">{renderActiveView()}</div>
        </main>
        <Toast
          notifications={notifications}
          onClose={(id) =>
            setNotifications((prev) => prev.filter((item) => item.id !== id))
          }
        />
        {pendingConfirm && (
          <ConfirmDialog
            options={pendingConfirm.options}
            onCancel={() => {
              pendingConfirm.resolve(false);
              setPendingConfirm(null);
            }}
            onConfirm={async () => {
              pendingConfirm.resolve(true);
              setPendingConfirm(null);
              return true;
            }}
          />
        )}
      </div>
    </BalancePrivacyProvider>
  );
}

export default App;
