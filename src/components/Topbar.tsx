import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  RefreshCw,
  Server,
  Lock,
  ChevronDown,
  Eye,
  EyeOff,
  Menu,
} from "lucide-react";
import { Client } from "../lib/steemClient";
import { TESTNET_ENABLED, TESTNET_NODE } from "../lib/network";

interface NodeInfo {
  value: string;
  label: string;
  ping: number | null;
  online: boolean;
}

const NODE_LIST: Omit<NodeInfo, "ping" | "online">[] = [
  { value: "https://api.steemit.com", label: "Steemit" },
  { value: "https://api.justyy.com", label: "Justyy" },
  { value: "https://steemd.steemworld.org", label: "SteemWorld" },
  { value: "https://api.moecki.online", label: "Moecki" },
];

async function pingNode(url: string): Promise<number | null> {
  try {
    // Use the same Rust-backed transport as the rest of the wallet so node
    // health reflects real RPC behaviour rather than a separate raw fetch path.
    const client = new Client(url, {
      timeout: 5000,
      failoverThreshold: 1,
      consoleOnFailover: false,
    });
    const start = performance.now();
    await client.call("condenser_api", "get_version", []);
    return Math.round(performance.now() - start);
  } catch {
    return null;
  }
}

interface TopbarProps {
  pageTitle: string;
  currentNode: string;
  onChangeNode: (node: string) => void;
  onRefresh: () => void;
  onLock: () => void;
  isRefreshing: boolean;
  hideBalances: boolean;
  onToggleHideBalances: () => void;
  onOpenNav: () => void;
  testnetEnabled?: boolean;
}

export const Topbar: React.FC<TopbarProps> = ({
  pageTitle,
  currentNode,
  onChangeNode,
  onRefresh,
  onLock,
  isRefreshing,
  hideBalances,
  onToggleHideBalances,
  onOpenNav,
  testnetEnabled = false,
}) => {
  const nodeOptions = useMemo(
    () =>
      testnetEnabled && TESTNET_ENABLED
        ? [...NODE_LIST, { value: TESTNET_NODE, label: "Moecki Test" }]
        : [...NODE_LIST],
    [testnetEnabled],
  );
  const [nodes, setNodes] = useState<NodeInfo[]>(() =>
    nodeOptions.map((n) => ({ ...n, ping: null, online: true })),
  );
  const [isNodeMenuOpen, setIsNodeMenuOpen] = useState(false);
  const [isPinging, setIsPinging] = useState(false);
  const nodeMenuRef = useRef<HTMLDivElement | null>(null);

  const measurePings = useCallback(async () => {
    setIsPinging(true);
    const results = await Promise.all(
      nodeOptions.map(async (n) => {
        const ms = await pingNode(n.value);
        return { ...n, ping: ms, online: ms !== null };
      }),
    );
    setNodes(results);
    setIsPinging(false);
  }, [nodeOptions]);

  // Refresh the list when testnet visibility changes.
  useEffect(() => {
    setNodes(nodeOptions.map((n) => ({ ...n, ping: null, online: true })));
  }, [nodeOptions]);

  // Latency is measured only while the RPC menu is open.
  useEffect(() => {
    if (!isNodeMenuOpen) return;
    setNodes((prev) => prev.map((n) => ({ ...n, ping: null, online: true })));
    void measurePings();
  }, [isNodeMenuOpen, measurePings]);

  // Close the node menu when clicking outside it or pressing Escape.
  useEffect(() => {
    if (!isNodeMenuOpen) return;

    const handlePointerDown = (event: MouseEvent) => {
      if (
        nodeMenuRef.current &&
        !nodeMenuRef.current.contains(event.target as Node)
      ) {
        setIsNodeMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsNodeMenuOpen(false);
    };

    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isNodeMenuOpen]);

  const currentLabel =
    nodes.find((node) => node.value === currentNode)?.label ?? currentNode;

  const latencyColor = (ms: number | null, online: boolean) => {
    if (isPinging && ms === null) return "var(--text-muted)";
    if (!online || ms === null) return "var(--error)";
    if (ms < 200) return "var(--success)";
    if (ms < 500) return "var(--warning)";
    if (ms < 1000) return "hsl(28 92% 55%)";
    return "var(--error)";
  };

  const latencyText = (ms: number | null, online: boolean) => {
    if (isPinging && ms === null) return "measuring…";
    if (!online || ms === null) return "offline";
    return `${ms} ms`;
  };

  return (
    <>
      <header className="topbar">
        <div className="topbar-left">
          <button
            type="button"
            className="topbar-menu-btn"
            onClick={onOpenNav}
            aria-label="Open navigation"
          >
            <Menu size={20} />
          </button>
          <h2 className="page-title">{pageTitle}</h2>
        </div>

        <div className="topbar-right">
          <div className="node-picker" ref={nodeMenuRef}>
            <button
              type="button"
              className={`node-trigger ${isNodeMenuOpen ? "open" : ""}`}
              onClick={() => setIsNodeMenuOpen((open) => !open)}
              aria-haspopup="listbox"
              aria-expanded={isNodeMenuOpen}
              title="Steem RPC node"
            >
              <Server
                size={14}
                style={{ color: "var(--text-muted)", flexShrink: 0 }}
              />
              <span className="node-trigger-label">{currentLabel}</span>
              <ChevronDown
                size={14}
                className="node-trigger-chevron"
                style={{
                  transform: isNodeMenuOpen ? "rotate(180deg)" : "none",
                }}
              />
            </button>

            {isNodeMenuOpen && (
              <div className="node-menu" role="listbox" aria-label="RPC node">
                {nodes.map((node) => {
                  const active = node.value === currentNode;
                  return (
                    <button
                      key={node.value}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`node-menu-item ${active ? "active" : ""}`}
                      onClick={() => {
                        onChangeNode(node.value);
                        setIsNodeMenuOpen(false);
                      }}
                    >
                      <span className="node-menu-label">{node.label}</span>
                      <span
                        className="node-latency"
                        style={{ color: latencyColor(node.ping, node.online) }}
                      >
                        {latencyText(node.ping, node.online)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            className={`theme-toggle ${hideBalances ? "is-active" : ""}`}
            onClick={onToggleHideBalances}
            title={hideBalances ? "Show balances" : "Hide balances"}
            aria-label={hideBalances ? "Show balances" : "Hide balances"}
            aria-pressed={hideBalances}
          >
            {hideBalances ? <Eye size={16} /> : <EyeOff size={16} />}
          </button>

          <button
            className="theme-toggle"
            onClick={onRefresh}
            disabled={isRefreshing}
            title="Refresh account data"
          >
            <RefreshCw
              size={16}
              style={{
                animation: isRefreshing ? "spin 1s linear infinite" : "none",
              }}
            />
          </button>

          <button
            className="theme-toggle"
            onClick={onLock}
            title="Lock wallet now"
            style={{ color: "var(--error)" }}
          >
            <Lock size={16} />
          </button>
        </div>
      </header>
    </>
  );
};
