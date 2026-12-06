import React, { useState, useRef, useEffect } from "react";
import {
  LayoutDashboard,
  ArrowLeftRight,
  Zap,
  KeyRound,
  UserCog,
  Landmark,
  Wrench,
  Sun,
  Moon,
  UserPlus,
  Trash2,
  Check,
  Lock,
  Settings,
  Shield,
  UsersRound,
  X,
} from "lucide-react";
import { AccountData, SavedAccount } from "../types";
import { Avatar } from "./Avatar";

interface SidebarProps {
  activeTab: string;
  setActiveTab: (tab: string) => void;
  accountName: string;
  accountData: AccountData | null;
  theme: "dark" | "light";
  toggleTheme: () => void;
  onLogout: () => void;
  savedAccounts: SavedAccount[];
  onSwitchAccount: (username: string) => void;
  onDeleteAccount: (username: string) => void;
  onAddAccount: () => void;
  mobileOpen: boolean;
  onClose: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeTab,
  setActiveTab,
  accountName,
  theme,
  toggleTheme,
  onLogout,
  savedAccounts,
  onSwitchAccount,
  onDeleteAccount,
  onAddAccount,
  mobileOpen,
  onClose,
}) => {
  const [showPopover, setShowPopover] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(event.target as Node)
      ) {
        const trigger = document.getElementById("user-avatar-trigger");
        if (trigger && trigger.contains(event.target as Node)) {
          return;
        }
        setShowPopover(false);
      }
    };

    if (showPopover) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [showPopover]);

  const menuItems = [
    { id: "dashboard", label: "Home", icon: LayoutDashboard },
    { id: "transfers", label: "Transfers", icon: ArrowLeftRight },
    { id: "power", label: "Power", icon: Zap },
    { id: "account", label: "Account", icon: UserCog },
    { id: "governance", label: "Governance", icon: Landmark },
    { id: "multisig", label: "MultiSig", icon: UsersRound },
    { id: "custom", label: "Custom", icon: Wrench },
    { id: "settings", label: "Settings", icon: Settings },
  ];

  return (
    <aside className={`sidebar${mobileOpen ? " mobile-open" : ""}`}>
      <div className="sidebar-brand">
        <div className="sidebar-logo">
          <img
            className="sidebar-logo-img"
            src="/logo-transparent-256.png"
            alt="Steem Vault"
            draggable={false}
          />
        </div>
        <button
          type="button"
          className="sidebar-close"
          onClick={onClose}
          aria-label="Close navigation"
        >
          <X size={18} />
        </button>
      </div>

      <nav className="sidebar-nav">
        {menuItems.map((item) => {
          const Icon = item.icon;
          return (
            <div
              key={item.id}
              className={`nav-item ${activeTab === item.id ? "active" : ""}`}
              onClick={() => {
                setActiveTab(item.id);
                onClose();
              }}
              title={item.label}
            >
              <Icon size={18} />
              <span>{item.label}</span>
            </div>
          );
        })}
      </nav>

      <div className="sidebar-footer" style={{ position: "relative" }}>
        {accountName && (
          <div
            id="user-avatar-trigger"
            className="user-identity"
            style={{ cursor: "pointer" }}
            onClick={() => setShowPopover(!showPopover)}
            title="Manage Accounts & Settings"
          >
            <Avatar
              username={accountName}
              style={{
                border: showPopover
                  ? "2px solid var(--primary)"
                  : "2px solid transparent",
                transition: "border var(--transition-fast)",
              }}
            />
            <div className="user-meta">
              <span className="user-name">@{accountName}</span>
              <span className="user-role">Manage accounts</span>
            </div>
          </div>
        )}

        {showPopover && (
          <div className="accounts-popover" ref={popoverRef}>
            <div className="popover-header">Saved Accounts</div>
            <div className="popover-list">
              {savedAccounts.map((acc) => (
                <div
                  key={acc.username}
                  className={`popover-account-item ${acc.username === accountName ? "active" : ""}`}
                  onClick={() => {
                    onSwitchAccount(acc.username);
                    setShowPopover(false);
                    onClose();
                  }}
                >
                  <div className="popover-account-info">
                    <Avatar username={acc.username} size={20} />
                    <span className="popover-account-username">
                      @{acc.username}
                    </span>
                    {acc.hasKeys ? (
                      <span title="Keys stored" style={{ display: "inline-flex" }}>
                        <Shield
                          size={12}
                          style={{ color: "var(--success)", marginLeft: "4px" }}
                        />
                      </span>
                    ) : (
                      <span title="No keys stored" style={{ display: "inline-flex" }}>
                        <KeyRound
                          size={12}
                          style={{ color: "var(--warning)", marginLeft: "4px" }}
                        />
                      </span>
                    )}
                    {acc.username === accountName && (
                      <Check
                        size={12}
                        style={{ color: "var(--success)", marginLeft: "4px" }}
                      />
                    )}
                  </div>
                  <button
                    className="theme-toggle"
                    style={{ padding: "4px" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteAccount(acc.username);
                    }}
                    title="Remove Account"
                  >
                    <Trash2 size={12} style={{ color: "var(--error)" }} />
                  </button>
                </div>
              ))}
              {savedAccounts.length === 0 && (
                <div
                  style={{
                    padding: "8px 16px",
                    fontSize: "0.75rem",
                    color: "var(--text-muted)",
                  }}
                >
                  No saved accounts.
                </div>
              )}
            </div>

            <div className="popover-actions">
              <button
                className="popover-btn"
                onClick={() => {
                  onAddAccount();
                  setShowPopover(false);
                  onClose();
                }}
              >
                <UserPlus size={14} />
                Add Account
              </button>
              <button
                className="popover-btn"
                onClick={() => {
                  setActiveTab("settings");
                  setShowPopover(false);
                  onClose();
                }}
              >
                <Settings size={14} />
                Settings
              </button>
              <button className="popover-btn" onClick={toggleTheme}>
                {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
                {theme === "dark" ? "Light Theme" : "Dark Theme"}
              </button>
              <button
                className="popover-btn popover-btn-danger"
                onClick={() => {
                  onLogout();
                  setShowPopover(false);
                  onClose();
                }}
                style={{ color: "var(--error)" }}
              >
                <Lock size={14} />
                Lock Wallet
              </button>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
